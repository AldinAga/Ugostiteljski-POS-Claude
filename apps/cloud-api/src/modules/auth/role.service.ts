import { Injectable, Inject, NotFoundException } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc } from 'drizzle-orm';

@Injectable()
export class RoleService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async create(data: {
    tenantId: string;
    name: string;
    description?: string;
    isSystem?: boolean;
    permissions?: Record<string, unknown>;
  }) {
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

  /**
   * `tenantId`, kad je prosleđen, ograničava lookup na uloge TOG tenanta —
   * sprečava zaposlenog jednog tenanta da po pogađanom/poznatom ID-u čita
   * (ili preko `update`/`delete`/`assignPermission`/`revokePermission` menja)
   * ulogu drugog tenanta. NotFoundException (ne ForbiddenException) na
   * cross-tenant promašaj — ne otkriva pozivaocu ni da resurs postoji.
   */
  async findById(id: string, tenantId?: string) {
    const predicates = [eq(schema.roles.id, id)];
    if (tenantId) predicates.push(eq(schema.roles.tenantId, tenantId));
    const [role] = await this.db
      .select()
      .from(schema.roles)
      .where(and(...predicates))
      .limit(1);
    if (!role) throw new NotFoundException('Role not found');
    return role;
  }

  async findByTenant(tenantId: string) {
    return this.db
      .select()
      .from(schema.roles)
      .where(eq(schema.roles.tenantId, tenantId))
      .orderBy(desc(schema.roles.createdAt));
  }

  async update(
    id: string,
    data: Partial<{ name: string; description: string; permissions: Record<string, unknown> }>,
    tenantId?: string
  ) {
    const predicates = [eq(schema.roles.id, id)];
    if (tenantId) predicates.push(eq(schema.roles.tenantId, tenantId));
    const [role] = await this.db
      .update(schema.roles)
      .set({ ...data, updatedAt: new Date() })
      .where(and(...predicates))
      .returning();
    if (!role) throw new NotFoundException('Role not found');
    return role;
  }

  async delete(id: string, tenantId?: string) {
    const role = await this.findById(id, tenantId);
    if (role.isSystem) throw new Error('Cannot delete system role');
    const predicates = [eq(schema.roles.id, id)];
    if (tenantId) predicates.push(eq(schema.roles.tenantId, tenantId));
    await this.db.delete(schema.roles).where(and(...predicates));
  }

  async assignPermission(roleId: string, permissionKey: string, tenantId?: string) {
    await this.findById(roleId, tenantId);
    await this.db
      .insert(schema.rolePermissions)
      .values({
        roleId,
        permissionKey,
        grantedAt: new Date(),
      })
      .onConflictDoNothing({
        target: [schema.rolePermissions.roleId, schema.rolePermissions.permissionKey],
      });
  }

  async revokePermission(roleId: string, permissionKey: string, tenantId?: string) {
    await this.findById(roleId, tenantId);
    await this.db
      .delete(schema.rolePermissions)
      .where(
        and(
          eq(schema.rolePermissions.roleId, roleId),
          eq(schema.rolePermissions.permissionKey, permissionKey)
        )
      );
  }
}
