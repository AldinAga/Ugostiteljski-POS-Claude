import { Injectable, Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, inArray } from 'drizzle-orm';

/**
 * Keys only the system role `owner` holds. The admin bypass and a custom role's grant do not reach
 * them (fiscal training mode decides what counts as turnover and VAT).
 */
export const OWNER_ONLY_PERMISSIONS: readonly string[] = ['fiscal.training.manage'];

@Injectable()
export class RbacService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  /**
   * Core permission resolver. Resolves whether the employee `employeeId`
   * in tenant `tenantId` is allowed to perform `permissionKey`.
   *
   * Effective permissions = union of permissions across all employee's roles
   * (both the role.permissions jsonb blob and the role_permissions junction).
   * System roles (isSystem = true) with name 'owner'/'admin' bypass and
   * are granted all access.
   */
  async canAccess(tenantId: string, employeeId: string, permissionKey: string): Promise<boolean> {
    // 1. Resolve employee's roles
    const roleRows = await this.db
      .select({
        id: schema.roles.id,
        name: schema.roles.name,
        isSystem: schema.roles.isSystem,
        permissions: schema.roles.permissions,
      })
      .from(schema.employeeRoles)
      .innerJoin(schema.roles, eq(schema.employeeRoles.roleId, schema.roles.id))
      .where(
        and(eq(schema.roles.tenantId, tenantId), eq(schema.employeeRoles.employeeId, employeeId))
      );

    if (!roleRows || roleRows.length === 0) return false;

    // Owner-only keys: neither the admin bypass nor a custom role's grant counts.
    if (OWNER_ONLY_PERMISSIONS.includes(permissionKey)) {
      return roleRows.some((r: any) => r.isSystem && r.name.toLowerCase() === 'owner');
    }

    // 2. System role bypass: 'owner' / 'admin' roles have all access
    if (
      roleRows.some(
        (r: any) =>
          r.isSystem && (r.name.toLowerCase() === 'owner' || r.name.toLowerCase() === 'admin')
      )
    ) {
      return true;
    }

    // 3. Check role.permissions jsonb blob (assumed to be an object of { key: true })
    for (const role of roleRows) {
      const perms = role.permissions as Record<string, boolean> | null;
      if (perms && perms[permissionKey] === true) return true;
    }

    // 4. Check role_permissions junction table
    const roleIds = roleRows.map((r: any) => r.id);
    const rolePermRows = await this.db
      .select()
      .from(schema.rolePermissions)
      .where(
        and(
          inArray(schema.rolePermissions.roleId, roleIds),
          eq(schema.rolePermissions.permissionKey, permissionKey)
        )
      );
    if (rolePermRows && rolePermRows.length > 0) return true;

    return false;
  }

  /** Whether the employee holds the system role `owner` in this tenant. */
  async isOwner(tenantId: string, employeeId: string): Promise<boolean> {
    const rows = await this.db
      .select({ name: schema.roles.name, isSystem: schema.roles.isSystem })
      .from(schema.employeeRoles)
      .innerJoin(schema.roles, eq(schema.employeeRoles.roleId, schema.roles.id))
      .where(
        and(eq(schema.roles.tenantId, tenantId), eq(schema.employeeRoles.employeeId, employeeId))
      );
    return rows.some((r: any) => r.isSystem && String(r.name).toLowerCase() === 'owner');
  }

  /**
   * Resolve the full set of effective permission keys for an employee.
   */
  async getEffectivePermissions(tenantId: string, employeeId: string): Promise<string[]> {
    const roleRows = await this.db
      .select({
        id: schema.roles.id,
        name: schema.roles.name,
        isSystem: schema.roles.isSystem,
        permissions: schema.roles.permissions,
      })
      .from(schema.employeeRoles)
      .innerJoin(schema.roles, eq(schema.employeeRoles.roleId, schema.roles.id))
      .where(
        and(eq(schema.roles.tenantId, tenantId), eq(schema.employeeRoles.employeeId, employeeId))
      );

    if (!roleRows || roleRows.length === 0) return [];

    if (
      roleRows.some(
        (r: any) =>
          r.isSystem && (r.name.toLowerCase() === 'owner' || r.name.toLowerCase() === 'admin')
      )
    ) {
      // Return the full known permission set
      const isOwner = roleRows.some((r: any) => r.isSystem && r.name.toLowerCase() === 'owner');
      const allPerms = await this.db.select().from(schema.permissions);
      return allPerms
        .map((p: any) => p.key as string)
        .filter((k: string) => isOwner || !OWNER_ONLY_PERMISSIONS.includes(k));
    }

    const keys = new Set<string>();
    for (const role of roleRows) {
      const perms = role.permissions as Record<string, boolean> | null;
      if (perms) {
        for (const [k, v] of Object.entries(perms)) {
          if (v === true) keys.add(k);
        }
      }
    }

    const roleIds = roleRows.map((r: any) => r.id);
    const rolePermRows = await this.db
      .select()
      .from(schema.rolePermissions)
      .where(inArray(schema.rolePermissions.roleId, roleIds));
    for (const rp of rolePermRows) {
      keys.add(rp.permissionKey);
    }

    return Array.from(keys).filter((k) => !OWNER_ONLY_PERMISSIONS.includes(k));
  }
}
