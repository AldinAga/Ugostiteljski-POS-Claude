import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';

/**
 * Same predicate RbacService.getEffectivePermissions uses for "full access":
 * a SYSTEM role named owner/admin. A tenant-created role that happens to be
 * called "Owner" is not the owner.
 */
export function isOwnerRoleName(name: string, isSystem: boolean): boolean {
  const n = name.toLowerCase();
  return isSystem && (n === 'owner' || n === 'admin');
}

/**
 * Recipients for owner-facing pushes (guest requests, daily summary). Without
 * an explicit list, dispatch falls back to EVERY active employee — fine for a
 * cash discrepancy, spam for "table 5 called a waiter" on eight phones.
 */
@Injectable()
export class OwnerRecipientsService {
  constructor(@Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>) {}

  async resolve(tenantId: string): Promise<string[]> {
    const rows = await this.db
      .select({
        employeeId: schema.employees.id,
        roleName: schema.roles.name,
        isSystem: schema.roles.isSystem,
      })
      .from(schema.employees)
      .innerJoin(schema.employeeRoles, eq(schema.employeeRoles.employeeId, schema.employees.id))
      .innerJoin(schema.roles, eq(schema.roles.id, schema.employeeRoles.roleId))
      .where(
        and(
          eq(schema.employees.tenantId, tenantId),
          eq(schema.roles.tenantId, tenantId),
          eq(schema.employees.isActive, true)
        )
      );
    return [
      ...new Set(
        rows.filter((r) => isOwnerRoleName(r.roleName, r.isSystem)).map((r) => r.employeeId)
      ),
    ];
  }
}
