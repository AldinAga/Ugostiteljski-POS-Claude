import { Injectable, Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc } from 'drizzle-orm';
import * as crypto from 'node:crypto';

@Injectable()
export class EmployeeService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async create(data: { tenantId: string; locationId?: string; email?: string; firstName: string; lastName: string; phone?: string; employeeCode: string; pin: string; userId?: string }) {
    const pinHash = this.hashPin(data.pin);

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

  async verifyPin(tenantId: string, employeeCode: string, pin: string): Promise<schema.Employee | null> {
    const employee = await this.findByCode(tenantId, employeeCode);
    if (!employee || !employee.isActive) return null;
    const providedHash = this.hashPin(pin);
    return providedHash === employee.pinHash ? employee : null;
  }

  private hashPin(pin: string): string {
    // Simple PBKDF2 - in production use bcrypt/argon2 via a dedicated service
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.pbkdf2Sync(pin, salt, 100000, 64, 'sha512').toString('hex');
    return `${salt}:${hash}`;
  }

  private verifyPinHash(pin: string, storedHash: string): boolean {
    const [salt, hash] = storedHash.split(':');
    const testHash = crypto.pbkdf2Sync(pin, salt, 100000, 64, 'sha512').toString('hex');
    return testHash === hash;
  }
}