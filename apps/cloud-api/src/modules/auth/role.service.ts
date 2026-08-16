import { Injectable, Inject, NotFoundException } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc } from 'drizzle-orm';

@Injectable()
export class RoleService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async create(data: { tenantId: string; name: string; description?: string; isSystem?: boolean; permissions?: Record<string, unknown> }) {
    const [role] = await this.db
      .insert(schema.roles)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
        name: data.name,
        description: data.description,
        isSystem: data.isSystem ?? false,
        permissions: data.permissions ?? {},
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return role;
  }

  async findById(id: string) {
    const [role] = await this.db.select().from(schema.roles).where(eq(schema.roles.id, id)).limit(1);
    return role;
  }

  async findByTenant(tenantId: string) {
    return this.db.select().from(schema.roles).where(eq(schema.roles.tenantId, tenantId)).orderBy(desc(schema.roles.createdAt));
  }

  async update(id: string, data: Partial<{ name: string; description: string; permissions: Record<string, unknown> }>) {
    const [role] = await this.db
      .update(schema.roles)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(schema.roles.id, id))
      .returning();
    return role;
  }

  async delete(id: string) {
    const role = await this.findById(id);
    if (!role) throw new NotFoundException('Role not found');
    if (role.isSystem) throw new Error('Cannot delete system role');
    await this.db.delete(schema.roles).where(eq(schema.roles.id, id));
  }

  async assignPermission(roleId: string, permissionKey: string) {
    await this.db.insert(schema.rolePermissions).values({
      roleId,
      permissionKey,
      grantedAt: new Date(),
    }).onConflictDoNothing({ target: [schema.rolePermissions.roleId, schema.rolePermissions.permissionKey] });
  }

  async revokePermission(roleId: string, permissionKey: string) {
    await this.db
      .delete(schema.rolePermissions)
      .where(and(eq(schema.rolePermissions.roleId, roleId), eq(schema.rolePermissions.permissionKey, permissionKey)));
  }
}