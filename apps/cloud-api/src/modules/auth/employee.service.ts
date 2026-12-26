import {
  BadRequestException,
  ConflictException,
  Injectable,
  Inject,
  NotFoundException,
  Optional,
  OnModuleInit,
} from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc, sql } from 'drizzle-orm';
import * as crypto from 'node:crypto';
import { PasswordHasherService } from '../../common/security/password-hasher.service';
import { lockEmployeeRow, markCredentialsChanged, revokeEmployeeKeys } from './mcp-key-revocation';
import { SessionFreshnessService } from './session-freshness.service';
import { isValidPin, PIN_LOOKUP_KEY, pinLookup } from '../../common/auth/pin-lookup';

const PIN_INDEX = 'employees_pin_lookup_tenant_idx';

/** What an employee without a PIN looks like in both PIN columns. */
const NO_PIN = { pinHash: null, pinLookup: null };

/** The two answers a PIN write can refuse with; the codes are what the UI switches on. */
function pinFormatError(): BadRequestException {
  return new BadRequestException({ code: 'PIN_FORMAT', message: 'PIN mora imati 4 do 6 cifara.' });
}

/**
 * Turns the unique violation of the per-restaurant PIN index into PIN_TAKEN and rethrows anything
 * else untouched. Matched on the constraint name, not just 23505: employee code and e-mail are
 * unique too, and calling those "PIN taken" would tell a manager the wrong thing to fix. drizzle
 * may wrap the driver error in `cause`.
 */
function rethrowPinTaken(err: unknown): never {
  for (const e of [err, (err as any)?.cause]) {
    if (e && (e as any).code === '23505') {
      const constraint = (e as any).constraint ?? '';
      const message = (e as any).message ?? '';
      if (constraint === PIN_INDEX || (!constraint && String(message).includes(PIN_INDEX))) {
        throw new ConflictException({
          code: 'PIN_TAKEN',
          message: 'Ovaj PIN već koristi drugi zaposleni. Izaberite drugi.',
        });
      }
    }
  }
  throw err;
}

@Injectable()
export class EmployeeService implements OnModuleInit {
  constructor(
    @Inject('DRIZZLE_DB') private db: any,
    private readonly passwordHasher: PasswordHasherService,
    @Inject(PIN_LOOKUP_KEY) private readonly pinLookupKey: string,
    // Optional: only used to drop a cached "this token is fresh" answer right after a local write.
    @Optional() private readonly sessions?: SessionFreshnessService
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
    if (!isValidPin(data.pin)) throw pinFormatError();
    const pinHash = await this.passwordHasher.hash(data.pin);

    // pin_hash and pin_lookup are written in the same statement: a row with one and not the other
    // would either be unreachable by PIN-only login or escape the per-restaurant uniqueness.
    let employee;
    try {
      [employee] = await this.db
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
          pinLookup: pinLookup(this.pinLookupKey, data.tenantId, data.pin),
          isActive: true,
          hiredAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning();
    } catch (err) {
      return rethrowPinTaken(err);
    }
    return employee;
  }

  /**
   * Sets an employee's PIN. The UPDATE itself is the guard on both counts: it is filtered on
   * (id, tenant_id), so another restaurant's employee is a NotFound and never written, and the
   * unique index on (tenant_id, pin_lookup) decides who wins when two employees race for one PIN,
   * so there is no read-then-write check to lose. pin_hash and pin_lookup change in one statement.
   * `exec` lets a caller that holds a transaction (the first-run wizard, which must roll its step
   * claim back with a refused PIN) run the write inside it.
   */
  async setPin(
    tenantId: string,
    employeeId: string,
    pin: string,
    exec: any = this.db,
    // The first-run wizard gives the owner their very first PIN right after activation: nothing was
    // reset, so the session that is doing it must not be ended. Every other caller ends sessions.
    options: { keepSessions?: boolean } = {}
  ): Promise<void> {
    if (!isValidPin(pin)) throw pinFormatError();
    const pinHash = await this.passwordHasher.hash(pin);
    const write = async (tx: any) => {
      // Revoke first, write second: if the PIN write is refused (taken, not found) the whole
      // transaction rolls back and the keys are still alive, which is what the tests prove.
      await lockEmployeeRow(tx, tenantId, employeeId);
      await revokeEmployeeKeys(tx, tenantId, employeeId);
      const rows: Array<{ id: string }> = await tx
        .update(schema.employees)
        .set({
          pinHash,
          pinLookup: pinLookup(this.pinLookupKey, tenantId, pin),
          updatedAt: new Date(),
          // Access tokens issued before this moment stop working (JwtAuthGuard), so a token
          // stolen before the reset cannot outlive it. Same statement as the PIN itself.
          ...(options.keepSessions ? {} : { credentialsChangedAt: new Date() }),
        })
        .where(and(eq(schema.employees.id, employeeId), eq(schema.employees.tenantId, tenantId)))
        .returning({ id: schema.employees.id });
      if (!rows.length) throw new NotFoundException('Employee not found');
    };
    try {
      if (exec === this.db) await this.db.transaction(write);
      else await write(exec);
      this.sessions?.forget(tenantId, employeeId);
    } catch (err) {
      if (err instanceof NotFoundException) throw err;
      return rethrowPinTaken(err);
    }
  }

  /**
   * The active employee of an active restaurant who holds this PIN, or null. The lookup digest
   * finds the one candidate; the argon2 check on pin_hash is what actually authenticates, so a
   * digest match alone never logs anyone in. Like verifyPassword, a miss still pays for one verify
   * so response time does not reveal whether a PIN exists.
   */
  async findByPin(tenantId: string, pin: string): Promise<schema.Employee | null> {
    if (!isValidPin(pin)) return null;
    const [row] = await this.db
      .select({ employee: schema.employees })
      .from(schema.employees)
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.employees.tenantId))
      .where(
        and(
          eq(schema.employees.tenantId, tenantId),
          eq(schema.employees.pinLookup, pinLookup(this.pinLookupKey, tenantId, pin)),
          eq(schema.employees.isActive, true),
          eq(schema.tenants.status, 'active')
        )
      )
      .limit(1);
    const employee: schema.Employee | undefined = row?.employee;
    if (!employee || !employee.pinHash) {
      await this.passwordHasher.verify(pin, await this.dummy());
      return null;
    }
    return (await this.passwordHasher.verify(pin, employee.pinHash)) ? employee : null;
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
  ): Promise<{ locationId: string | null; credentialsChangedAt: Date | null } | null> {
    const [row] = await this.db
      .select({
        locationId: schema.employees.locationId,
        credentialsChangedAt: schema.employees.credentialsChangedAt,
      })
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
    return row
      ? {
          locationId: row.locationId ?? null,
          credentialsChangedAt: row.credentialsChangedAt ?? null,
        }
      : null;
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
    const employee = await this.db.transaction(async (tx: any) => {
      await lockEmployeeRow(tx, tenantId, id); // serialise with key creation, like the other changes
      const [row] = await tx
        .update(schema.employees)
        // A deactivated employee gives up their PIN in the same statement (see delete()).
        .set({
          ...data,
          ...(data.isActive === false ? { ...NO_PIN, credentialsChangedAt: new Date() } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(schema.employees.id, id), eq(schema.employees.tenantId, tenantId)))
        .returning();
      if (!row) throw new NotFoundException('Employee not found');
      if (data.isActive === false) await revokeEmployeeKeys(tx, tenantId, id);
      return row;
    });
    this.sessions?.forget(tenantId, id);
    return employee;
  }

  async delete(id: string, tenantId: string) {
    await this.db.transaction(async (tx: any) => {
      const updated = await tx
        .update(schema.employees)
        // pin_lookup is unique per restaurant, so a leaver who keeps theirs would hold a PIN nobody
        // else can ever be given. Cleared together with the flag: one statement, no window in which
        // an inactive employee still owns a PIN.
        .set({
          isActive: false,
          ...NO_PIN,
          credentialsChangedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(schema.employees.id, id), eq(schema.employees.tenantId, tenantId)))
        .returning({ id: schema.employees.id });
      if (!updated.length) throw new NotFoundException('Employee not found');
      await revokeEmployeeKeys(tx, tenantId, id);
    });
    this.sessions?.forget(tenantId, id);
  }

  async assignRole(employeeId: string, roleId: string, tenantId: string) {
    await this.ensureEmployee(employeeId, tenantId);
    // BOTH sides have to be checked. `employee_roles` has no tenant_id, and
    // neither of its foreign keys constrains the employee and the role to the
    // same tenant — the database will happily accept the pair. Checking only
    // the employee let a tenant admin bind ANOTHER tenant's role onto their own
    // staff, which `getRoles` then disclosed by name.
    await this.ensureRoleBelongsToTenant(roleId, tenantId);
    await this.db.transaction(async (tx: any) => {
      await lockEmployeeRow(tx, tenantId, employeeId); // serialise with key creation
      const inserted = await tx
        .insert(schema.employeeRoles)
        .values({
          employeeId,
          roleId,
          assignedAt: new Date(),
        })
        .onConflictDoNothing({
          target: [schema.employeeRoles.employeeId, schema.employeeRoles.roleId],
        })
        .returning({ roleId: schema.employeeRoles.roleId });
      // Granting a role the employee already holds changes nothing: no session, key or offline
      // assertion should end because of it.
      if (!inserted.length) return;
      // A key was issued under the standing the employee had; a role change ends it, and so does
      // every access token issued before it.
      await revokeEmployeeKeys(tx, tenantId, employeeId);
      await markCredentialsChanged(tx, tenantId, employeeId);
    });
    this.sessions?.forget(tenantId, employeeId);
  }

  async revokeRole(employeeId: string, roleId: string, tenantId: string) {
    await this.ensureEmployee(employeeId, tenantId);
    await this.db.transaction(async (tx: any) => {
      await lockEmployeeRow(tx, tenantId, employeeId); // serialise with key creation
      const removed = await tx
        .delete(schema.employeeRoles)
        .where(
          and(
            eq(schema.employeeRoles.employeeId, employeeId),
            eq(schema.employeeRoles.roleId, roleId)
          )
        )
        .returning({ roleId: schema.employeeRoles.roleId });
      if (!removed.length) return; // the employee never held it: nothing changed
      await revokeEmployeeKeys(tx, tenantId, employeeId);
      await markCredentialsChanged(tx, tenantId, employeeId);
    });
    this.sessions?.forget(tenantId, employeeId);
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
