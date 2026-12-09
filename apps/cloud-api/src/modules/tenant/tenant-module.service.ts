import { Injectable, Inject } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { getAllModules } from '@pos/module-registry';
import type { ModuleKey } from '@pos/module-registry';
import {
  collectDependencyChain,
  findLicenceBlock,
  findOverrideBlock,
} from '../../common/guards/module-access';
import * as schema from '../../database/schema';

/**
 * Tenant-facing half of the LOCAL TENANT DISABLE tier (Phase 1 §7 tier 7):
 * lets a tenant's own admin voluntarily turn off a module their plan
 * is licensed for (e.g. "we don't use Inventory"). Always writes
 * `set_by_actor_type: 'tenant_admin'` (see `TenantModuleController` for why
 * that field is never client-settable). See `ModuleGuard`'s doc comment for
 * the full precedence chain this sits in.
 */
@Injectable()
export class TenantModuleService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  async setLocalDisable(
    tenantId: string,
    moduleKey: ModuleKey,
    data: { enabled: boolean; setBy: string; reason?: string }
  ) {
    const now = new Date();
    const [row] = await this.db
      .insert(schema.tenantModuleSettings)
      .values({
        id: crypto.randomUUID(),
        tenantId,
        moduleKey,
        enabled: data.enabled,
        setByActorType: 'tenant_admin',
        setBy: data.setBy,
        setAt: now,
        reason: data.reason ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          schema.tenantModuleSettings.tenantId,
          schema.tenantModuleSettings.moduleKey,
          schema.tenantModuleSettings.setByActorType,
        ],
        set: {
          enabled: data.enabled,
          setBy: data.setBy,
          setAt: now,
          reason: data.reason ?? null,
          updatedAt: now,
        },
      })
      .returning();
    return row;
  }

  /**
   * Settings-screen view: the effective state of every registry module for this tenant, computed
   * by the same functions ModuleGuard uses (`common/guards/module-access`). Tenant-wide: a
   * location-level disable does not turn the module off here, it only drops that location from
   * `activeLocationIds`.
   *
   * Only fields the data can fill: the registry carries no description or category, and a
   * central change leaves no local timestamp (Centralni admin edits the licence itself), so
   * `description`/`category` are null and `lastChanged*` describe the tenant's own row only.
   */
  async listModules(tenantId: string, licence: { state: string; modules: ReadonlySet<string> }) {
    const [tenantRows, locationRows, activeLocations] = await Promise.all([
      this.db
        .select()
        .from(schema.tenantModuleSettings)
        .where(eq(schema.tenantModuleSettings.tenantId, tenantId)),
      this.db
        .select()
        .from(schema.locationModuleSettings)
        .where(eq(schema.locationModuleSettings.tenantId, tenantId)),
      this.db
        .select({ id: schema.locations.id })
        .from(schema.locations)
        .where(and(eq(schema.locations.tenantId, tenantId), eq(schema.locations.isActive, true))),
    ]);
    const locationIds: string[] = activeLocations.map((l: { id: string }) => l.id);

    return Object.values(getAllModules()).map((mod) => {
      const chain = collectDependencyChain(mod.key);
      const licenceBlock = findLicenceBlock(chain, licence.modules);
      // Tenant-wide verdict: tiers 4/6/7 with no location context.
      const tenantBlock = findOverrideBlock(chain, tenantRows, []);
      const enabled = licenceBlock === null && tenantBlock === null;
      const own = tenantRows.find(
        (r: any) => r.moduleKey === mod.key && r.setByActorType === 'tenant_admin'
      );

      let effectiveReason: string | null = null;
      if (licenceBlock) {
        effectiveReason = licenceBlock === mod.key ? 'not_in_licence' : 'dependency_not_in_licence';
      } else if (tenantBlock) {
        effectiveReason =
          tenantBlock.key === mod.key ? 'disabled_by_tenant' : 'dependency_disabled_by_tenant';
      }

      return {
        key: mod.key,
        name: mod.name,
        description: null,
        category: null,
        surfaces: mod.surfaces,
        tenantToggleAllowed: mod.tenant_toggle_allowed,
        effectiveState: enabled ? 'enabled' : 'disabled',
        effectiveReason,
        entitlement: { allowed: licence.modules.has(mod.key), licenceState: licence.state },
        centralLock: {
          locked: licenceBlock !== null,
          reason: licenceBlock
            ? licenceBlock === mod.key
              ? 'not_in_licence'
              : 'dependency_not_in_licence'
            : null,
          dependency: licenceBlock && licenceBlock !== mod.key ? licenceBlock : null,
        },
        localEnabled: own ? own.enabled : null,
        localReason: own?.reason ?? null,
        dependenciesSatisfied: mod.dependencies.every((dep) => {
          const depChain = collectDependencyChain(dep);
          return (
            findLicenceBlock(depChain, licence.modules) === null &&
            findOverrideBlock(depChain, tenantRows, []) === null
          );
        }),
        activeLocationIds: enabled
          ? locationIds.filter(
              (locationId) =>
                findOverrideBlock(
                  chain,
                  [],
                  locationRows.filter((r: any) => r.locationId === locationId)
                ) === null
            )
          : [],
        lastChangedAt: own ? own.setAt : null,
        lastChangedSource: own ? own.setByActorType : null,
      };
    });
  }

  /**
   * Audit rows of this tenant about one module. PATCH /modules/:moduleKey is audited by the
   * global interceptor with resource_type 'modules' and the updated settings row in `after`,
   * which is where the module key lives (resource_id is null: the route param is not `:id`).
   */
  async listAudit(tenantId: string, moduleKey: ModuleKey, page: { limit: number; offset: number }) {
    const where = and(
      eq(schema.auditLogs.tenantId, tenantId),
      eq(schema.auditLogs.resourceType, 'modules'),
      sql`${schema.auditLogs.after}->>'moduleKey' = ${moduleKey}`
    );
    const [rows, total] = await Promise.all([
      this.db
        .select()
        .from(schema.auditLogs)
        .where(where)
        .orderBy(desc(schema.auditLogs.createdAt))
        .limit(page.limit)
        .offset(page.offset),
      this.db
        .select({ count: sql<number>`count(*)` })
        .from(schema.auditLogs)
        .where(where),
    ]);
    return { data: rows, total: Number(total[0]?.count ?? 0), ...page };
  }
}
