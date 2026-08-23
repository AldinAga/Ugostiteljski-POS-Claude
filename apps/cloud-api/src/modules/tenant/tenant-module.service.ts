import { Injectable, Inject } from '@nestjs/common';
import type { ModuleKey } from '@pos/module-registry';
import * as schema from '../../database/schema';

/**
 * Tenant-facing half of the LOCAL TENANT DISABLE tier (Phase 1 §7 tier 7):
 * lets a tenant's own admin voluntarily turn off a module their plan
 * entitles them to (e.g. "we don't use Inventory"). Always writes
 * `set_by_actor_type: 'tenant_admin'` — this service has no way to write a
 * `'central_admin'` row, which is the whole point (see
 * `TenantModuleController` for why that field is never client-settable
 * here). See `ModuleGuard`'s doc comment for the full precedence chain this
 * sits in, and `CentralModuleService.setCentralOverride` for the
 * central-admin counterpart this table also carries.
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
}
