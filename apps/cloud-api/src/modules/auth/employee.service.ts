import { Injectable, Inject, NotFoundException, OnModuleInit } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc, sql } from 'drizzle-orm';
import * as crypto from 'node:crypto';
import { PasswordHasherService } from '../../common/security/password-hasher.service';

@Injectable()
export class EmployeeService implements OnModuleInit {
  constructor(
    @Inject('DRIZZLE_DB') private db: any,
    private readonly passwordHasher: PasswordHasherService
  ) {}

  async create(data: {
    tenantId: string;
    locationId?: string;
    email?: string;
    firstName: string;
    lastName: string;
    phone?: string;
    employeeCode: string;
    pin: string;
    userId?: string;
  }) {
    const pinHash = await this.passwordHasher.hash(data.pin);

    const [employee] = await this.db
      .insert(schema.employees)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
        locationId: data.locationId,
        userId: data.userId,
        email: data.email,
        firstName: data.firstName,
        lastName: data.lastName,
        phone: data.phone,
        employeeCode: data.employeeCode,
        pinHash,
        isActive: true,
        hiredAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return employee;
  }

  /**
   * `tenantId` je OBAVEZAN: ograničava lookup na zaposlene TOG tenanta i time
   * sprečava zaposlenog jednog tenanta da po pogađanom/poznatom ID-u čita (ili
   * preko `update`/`delete`/`assignRole`/`revokeRole`/`getRoles` menja)
   * zaposlenog drugog tenanta. NotFoundException (ne ForbiddenException) na
   * cross-tenant promašaj — ne otkriva pozivaocu ni da resurs postoji.
   *
   * Bio je opcion, sa uslovnim predikatom. To je oblik zbog kojeg su tri
   * endpointa isporučena bez ijednog tenant opsega: parametar se uvede kao
   * opcion da bi se postojeći pozivaoci i dalje prevodili, pa se nikad ne
   * dopune, i ništa ne pukne.
   */
  /**
   * The employee, if active in a tenant that is itself active; null otherwise (unknown, other
   * tenant, deactivated, or tenant suspended/deleted). Used where a stateless credential (JWT,
   * employee assertion) must not outlive a deactivation.
   */
  async findActiveInActiveTenant(
    tenantId: string,
    employeeId: string
  ): Promise<{ locationId: string | null } | null> {
    const [row] = await this.db
      .select({ locationId: schema.employees.locationId })
      .from(schema.employees)
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.employees.tenantId))
      .where(
        and(
          eq(schema.employees.id, employeeId),
          eq(schema.employees.tenantId, tenantId),
          eq(schema.employees.isActive, true),
          eq(schema.tenants.status, 'active')
        )
      )
      .limit(1);
    return row ? { locationId: row.locationId ?? null } : null;
  }

  async findById(id: string, tenantId: string) {
    const [employee] = await this.db
      .select()
      .from(schema.employees)
      .where(and(eq(schema.employees.id, id), eq(schema.employees.tenantId, tenantId)))
      .limit(1);
    if (!employee) throw new NotFoundException('Employee not found');
    return employee;
  }

  /**
   * Whether the tenant is a demo (feature #9, tenants.is_demo). Read from the
   * authenticated tenant id only, so the DEMO chip can never be toggled by a client.
   */
  async isDemoTenant(tenantId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ isDemo: schema.tenants.isDemo })
      .from(schema.tenants)
      .where(eq(schema.tenants.id, tenantId))
      .limit(1);
    return row?.isDemo === true;
  }

  /** Interno: proverava da zaposleni pripada tenantu, bez izlaganja punog objekta. */
  private async ensureEmployee(id: string, tenantId: string) {
    return this.findById(id, tenantId);
  }

  async findByTenant(tenantId: string, activeOnly = false) {
    const where = activeOnly
      ? and(eq(schema.employees.tenantId, tenantId), eq(schema.employees.isActive, true))
      : eq(schema.employees.tenantId, tenantId);
    return this.db
      .select()
      .from(schema.employees)
      .where(where)
      .orderBy(desc(schema.employees.createdAt));
  }

  async findByCode(tenantId: string, employeeCode: string) {
    const [employee] = await this.db
      .select()
      .from(schema.employees)
      .where(
        and(
          eq(schema.employees.tenantId, tenantId),
          eq(schema.employees.employeeCode, employeeCode)
        )
      )
      .limit(1);
    return employee;
  }

  async update(
    id: string,
    data: Partial<{
      email: string;
      firstName: string;
      lastName: string;
      phone: string;
      isActive: boolean;
      locationId: string;
    }>,
    tenantId: string
  ) {
    const [employee] = await this.db
      .update(schema.employees)
      .set({ ...data, updatedAt: new Date() })
      .where(and(eq(schema.employees.id, id), eq(schema.employees.tenantId, tenantId)))
      .returning();
    if (!employee) throw new NotFoundException('Employee not found');
    return employee;
  }

  async delete(id: string, tenantId: string) {
    const updated = await this.db
      .update(schema.employees)
      .set({ isActive: false, updatedAt: new Date() })
      .where(and(eq(schema.employees.id, id), eq(schema.employees.tenantId, tenantId)))
      .returning({ id: schema.employees.id });
    if (!updated.length) throw new NotFoundException('Employee not found');
  }

  async assignRole(employeeId: string, roleId: string, tenantId: string) {
    await this.ensureEmployee(employeeId, tenantId);
    // BOTH sides have to be checked. `employee_roles` has no tenant_id, and
    // neither of its foreign keys constrains the employee and the role to the
    // same tenant — the database will happily accept the pair. Checking only
    // the employee let a tenant admin bind ANOTHER tenant's role onto their own
    // staff, which `getRoles` then disclosed by name.
    await this.ensureRoleBelongsToTenant(roleId, tenantId);
    await this.db
      .insert(schema.employeeRoles)
      .values({
        employeeId,
        roleId,
        assignedAt: new Date(),
      })
      .onConflictDoNothing({
        target: [schema.employeeRoles.employeeId, schema.employeeRoles.roleId],
      });
  }

  async revokeRole(employeeId: string, roleId: string, tenantId: string) {
    await this.ensureEmployee(employeeId, tenantId);
    await this.db
      .delete(schema.employeeRoles)
      .where(
        and(
          eq(schema.employeeRoles.employeeId, employeeId),
          eq(schema.employeeRoles.roleId, roleId)
        )
      );
  }

  /**
   * A role exists for this tenant, or the caller is told the role does not
   * exist. Not "does not belong to you" — that distinction confirms the id.
   */
  private async ensureRoleBelongsToTenant(roleId: string, tenantId: string) {
    const [role] = await this.db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(and(eq(schema.roles.id, roleId), eq(schema.roles.tenantId, tenantId)))
      .limit(1);
    if (!role) throw new NotFoundException('Role not found');
  }

  async getRoles(employeeId: string, tenantId: string) {
    await this.ensureEmployee(employeeId, tenantId);
    // The join reaches `roles`, which IS tenant-owned, and scoping only the
    // outer table is the classic shape of a scoped query that leaks: any
    // foreign pair already in employee_roles — planted by the assignRole gap
    // above, or by a direct write — was returned here by name and isSystem
    // flag.
    const predicates = [
      eq(schema.employeeRoles.employeeId, employeeId),
      eq(schema.roles.tenantId, tenantId),
    ];
    const rows = await this.db
      .select({
        roleId: schema.employeeRoles.roleId,
        roleName: schema.roles.name,
        isSystem: schema.roles.isSystem,
      })
      .from(schema.employeeRoles)
      .innerJoin(schema.roles, eq(schema.employeeRoles.roleId, schema.roles.id))
      .where(and(...predicates));
    return rows;
  }

  async findByEmail(tenantId: string, email: string) {
    const [employee] = await this.db
      .select()
      .from(schema.employees)
      .where(
        and(
          eq(schema.employees.tenantId, tenantId),
          // Case-insensitive: owner activation stores the e-mail lower-cased, and people type
          // their address with whatever casing they remember.
          sql`lower(${schema.employees.email}) = lower(${email})`
        )
      )
      .limit(1);
    return employee;
  }

  /** Pre-warmed at boot (like LoginDiscoveryService) so the first miss is not the slow one. */
  async onModuleInit(): Promise<void> {
    await this.dummy();
  }

  private dummy(): Promise<string> {
    this.dummyHash ??= this.passwordHasher.hash('employee-service-dummy');
    return this.dummyHash;
  }

  /** Hashed once per process: a constant-cost target when there is no real hash to check. */
  private dummyHash: Promise<string> | null = null;

  /**
   * Email + password inside ONE restaurant, which must be active. Whatever is missing (no such
   * account, inactive, no password, restaurant not active) one argon2 verify still runs, against
   * a dummy hash, so response time does not tell a caller which e-mails exist in a tenant; the
   * tenant-less login (LoginDiscoveryService) pads its verifies for the same reason.
   */
  async verifyPassword(
    tenantId: string,
    email: string,
    password: string
  ): Promise<schema.Employee | null> {
    const [row] = await this.db
      .select({ employee: schema.employees })
      .from(schema.employees)
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.employees.tenantId))
      .where(
        and(
          eq(schema.employees.tenantId, tenantId),
          eq(schema.tenants.status, 'active'),
          // Same case-insensitive match as findByEmail.
          sql`lower(${schema.employees.email}) = lower(${email})`
        )
      )
      .limit(1);
    const employee: schema.Employee | undefined = row?.employee;
    if (!employee || !employee.isActive || !employee.passwordHash) {
      await this.passwordHasher.verify(password, await this.dummy());
      return null;
    }
    return (await this.passwordHasher.verify(password, employee.passwordHash)) ? employee : null;
  }

  async verifyPin(
    tenantId: string,
    employeeCode: string,
    pin: string
  ): Promise<schema.Employee | null> {
    const employee = await this.findByCode(tenantId, employeeCode);
    if (!employee || !employee.isActive) return null;
    if (!employee.pinHash) return null;
    return (await this.passwordHasher.verify(pin, employee.pinHash)) ? employee : null;
  }
}
