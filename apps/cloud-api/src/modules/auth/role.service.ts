import { ConflictException, Injectable, Inject, NotFoundException } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc, sql } from 'drizzle-orm';
import { impliedBy, withImpliedPermissions } from './implied-permissions';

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
        // See implied-permissions.ts: a role that can take orders must also be
        // able to read the menu and floor plan the POS needs to take them.
        permissions: withImpliedPermissions(data.permissions ?? {}),
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return role;
  }

  /**
   * `tenantId` je OBAVEZAN: ograničava lookup na uloge TOG tenanta —
   * sprečava zaposlenog jednog tenanta da po pogađanom/poznatom ID-u čita
   * (ili preko `update`/`delete`/`assignPermission`/`revokePermission` menja)
   * ulogu drugog tenanta. NotFoundException (ne ForbiddenException) na
   * cross-tenant promašaj — ne otkriva pozivaocu ni da resurs postoji.
   */
  async findById(id: string, tenantId: string) {
    const [role] = await this.db
      .select()
      .from(schema.roles)
      .where(and(eq(schema.roles.id, id), eq(schema.roles.tenantId, tenantId)))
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
    tenantId: string
  ) {
    const [role] = await this.db
      .update(schema.roles)
      .set({
        ...data,
        ...(data.permissions ? { permissions: withImpliedPermissions(data.permissions) } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(schema.roles.id, id), eq(schema.roles.tenantId, tenantId)))
      .returning();
    if (!role) throw new NotFoundException('Role not found');
    return role;
  }

  /**
   * The DELETE is the guard, not a read before it.
   *
   * This was a check-then-write: `findById` enforced the tenant and the
   * `isSystem` rule, and the DELETE then ran with its own predicate that no
   * test could reach — mutating it away changed nothing, because the read had
   * already thrown. A predicate that cannot be reached cannot be trusted, and
   * the house rule for anything that mutates is that the statement itself
   * carries the condition (see `PaymentService.closeCashSession`).
   *
   * So the tenant and the `isSystem` rule both live in the DELETE's WHERE, and
   * the returned row is what says whether it applied. The read only runs when
   * nothing was deleted, and only to tell the caller WHICH reason — a role that
   * is not theirs and a role that does not exist must stay indistinguishable.
   */
  async delete(id: string, tenantId: string) {
    const [deleted] = await this.db
      .delete(schema.roles)
      .where(
        and(
          eq(schema.roles.id, id),
          eq(schema.roles.isSystem, false),
          eq(schema.roles.tenantId, tenantId)
        )
      )
      .returning({ id: schema.roles.id });

    if (deleted) return;

    // Nothing matched. Distinguish "system role" from "not yours / not found",
    // and do it with a SCOPED read so the second answer never confirms that
    // another tenant's role exists.
    await this.findById(id, tenantId);
    throw new ConflictException('Cannot delete system role');
  }

  async assignPermission(roleId: string, permissionKey: string, tenantId: string) {
    await this.findById(roleId, tenantId);
    // The key plus the read keys it implies (implied-permissions.ts).
    const keys = [permissionKey, ...impliedBy(permissionKey)];
    await this.db
      .insert(schema.rolePermissions)
      .values(keys.map((key) => ({ roleId, permissionKey: key, grantedAt: new Date() })))
      .onConflictDoNothing({
        target: [schema.rolePermissions.roleId, schema.rolePermissions.permissionKey],
      });
  }

  async revokePermission(roleId: string, permissionKey: string, tenantId: string) {
    await this.findById(roleId, tenantId);
    await this.db
      .delete(schema.rolePermissions)
      .where(
        and(
          eq(schema.rolePermissions.roleId, roleId),
          eq(schema.rolePermissions.permissionKey, permissionKey)
        )
      );
    // RbacService.canAccess unions the junction with the roles.permissions jsonb blob (seed and
    // migrations grant into both), so a revoke that leaves the key in the blob revokes nothing.
    await this.db
      .update(schema.roles)
      .set({ permissions: sql`${schema.roles.permissions} - ${permissionKey}::text` })
      .where(and(eq(schema.roles.id, roleId), eq(schema.roles.tenantId, tenantId)));
  }
}
