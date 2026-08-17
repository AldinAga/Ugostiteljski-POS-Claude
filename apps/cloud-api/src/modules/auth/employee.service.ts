import { Injectable, Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc } from 'drizzle-orm';
import * as crypto from 'node:crypto';
import { PasswordHasherService } from '../../common/security/password-hasher.service';

@Injectable()
export class EmployeeService {
  constructor(
    @Inject('DRIZZLE_DB') private db: any,
    private readonly passwordHasher: PasswordHasherService,
  ) {}

  async create(data: { tenantId: string; locationId?: string; email?: string; firstName: string; lastName: string; phone?: string; employeeCode: string; pin: string; userId?: string }) {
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

  async findById(id: string) {
    const [employee] = await this.db.select().from(schema.employees).where(eq(schema.employees.id, id)).limit(1);
    return employee;
  }

  async findByTenant(tenantId: string, activeOnly = false) {
    const where = activeOnly
      ? and(eq(schema.employees.tenantId, tenantId), eq(schema.employees.isActive, true))
      : eq(schema.employees.tenantId, tenantId);
    return this.db.select().from(schema.employees).where(where).orderBy(desc(schema.employees.createdAt));
  }

  async findByCode(tenantId: string, employeeCode: string) {
    const [employee] = await this.db
      .select()
      .from(schema.employees)
      .where(and(eq(schema.employees.tenantId, tenantId), eq(schema.employees.employeeCode, employeeCode)))
      .limit(1);
    return employee;
  }

  async update(id: string, data: Partial<{ email: string; firstName: string; lastName: string; phone: string; isActive: boolean; locationId: string }>) {
    const [employee] = await this.db
      .update(schema.employees)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(schema.employees.id, id))
      .returning();
    return employee;
  }

  async delete(id: string) {
    await this.db.update(schema.employees).set({ isActive: false, updatedAt: new Date() }).where(eq(schema.employees.id, id));
  }

  async assignRole(employeeId: string, roleId: string) {
    await this.db.insert(schema.employeeRoles).values({
      employeeId,
      roleId,
      assignedAt: new Date(),
    }).onConflictDoNothing({ target: [schema.employeeRoles.employeeId, schema.employeeRoles.roleId] });
  }

  async revokeRole(employeeId: string, roleId: string) {
    await this.db
      .delete(schema.employeeRoles)
      .where(and(eq(schema.employeeRoles.employeeId, employeeId), eq(schema.employeeRoles.roleId, roleId)));
  }

  async getRoles(employeeId: string) {
    const rows = await this.db
      .select({ roleId: schema.employeeRoles.roleId, roleName: schema.roles.name, isSystem: schema.roles.isSystem })
      .from(schema.employeeRoles)
      .innerJoin(schema.roles, eq(schema.employeeRoles.roleId, schema.roles.id))
      .where(eq(schema.employeeRoles.employeeId, employeeId));
    return rows;
  }

  async findByEmail(tenantId: string, email: string) {
    const [employee] = await this.db
      .select()
      .from(schema.employees)
      .where(and(eq(schema.employees.tenantId, tenantId), eq(schema.employees.email, email)))
      .limit(1);
    return employee;
  }

  async verifyPassword(tenantId: string, email: string, password: string): Promise<schema.Employee | null> {
    const employee = await this.findByEmail(tenantId, email);
    if (!employee || !employee.isActive || !employee.passwordHash) return null;
    return (await this.passwordHasher.verify(password, employee.passwordHash)) ? employee : null;
  }

  async verifyPin(tenantId: string, employeeCode: string, pin: string): Promise<schema.Employee | null> {
    const employee = await this.findByCode(tenantId, employeeCode);
    if (!employee || !employee.isActive) return null;
    if (!employee.pinHash) return null;
    return (await this.passwordHasher.verify(pin, employee.pinHash)) ? employee : null;
  }
}