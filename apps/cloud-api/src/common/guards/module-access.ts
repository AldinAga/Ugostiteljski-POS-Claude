import { getModule } from '@pos/module-registry';
import type { ModuleKey } from '@pos/module-registry';

/**
 * The module precedence rules (Phase 1 §7 tiers 4/6/7/8) as pure functions. ModuleGuard (one
 * request, one module) and GET /modules (every module, for the settings screen) both call these,
 * so "is this module on?" has exactly one definition.
 */

/** Transitive closure of a module's dependencies, the module itself first. */
export function collectDependencyChain(key: ModuleKey): ModuleKey[] {
  const seen = new Set<ModuleKey>();
  const stack: ModuleKey[] = [key];

  while (stack.length > 0) {
    const current = stack.pop() as ModuleKey;
    if (seen.has(current)) continue;
    seen.add(current);

    const module = getModule(current);
    if (module) {
      for (const dep of module.dependencies) {
        if (!seen.has(dep)) stack.push(dep);
      }
    }
  }

  return Array.from(seen);
}

/** Tier 4 + 6: the first module of the chain that the licence does not include, if any. */
export function findLicenceBlock(
  chain: readonly ModuleKey[],
  licenceModules: ReadonlySet<string>
): ModuleKey | null {
  return chain.find((key) => !licenceModules.has(key)) ?? null;
}

export interface ModuleOverrideBlock {
  tier: 'tenant' | 'location';
  key: ModuleKey;
}

/**
 * Tiers 7/8, in the guard's order (per module of the chain: tenant row first, then location row).
 * `tenantRows` must already be this tenant's; only `tenant_admin` rows count. `locationRows` must
 * already be limited to the one location being asked about (pass [] for "no location context").
 */
export function findOverrideBlock(
  chain: readonly ModuleKey[],
  tenantRows: ReadonlyArray<{ moduleKey: string; setByActorType: string; enabled: boolean }>,
  locationRows: ReadonlyArray<{ moduleKey: string; enabled: boolean }>
): ModuleOverrideBlock | null {
  for (const key of chain) {
    const tenantRow = tenantRows.find(
      (r) => r.moduleKey === key && r.setByActorType === 'tenant_admin'
    );
    if (tenantRow && tenantRow.enabled === false) return { tier: 'tenant', key };

    const locationRow = locationRows.find((r) => r.moduleKey === key);
    if (locationRow && locationRow.enabled === false) return { tier: 'location', key };
  }
  return null;
}
