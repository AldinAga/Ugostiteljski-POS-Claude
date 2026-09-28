import { ALL_MODULES, type ModuleKey } from '@pos/module-registry';

/**
 * The single reader of `plans.features`. Every code path that turns a plan row into module
 * keys (the central plan view, entitlement issuance) goes through here, because the column
 * has held two incompatible shapes and reading it with `Array.prototype.includes` silently
 * entitled nothing for the object shape — every module `entitled:false`, so a freshly
 * created tenant 403'd on `/auth/me` ("Module 'identity' is not entitled").
 *
 * Canonical shape (what `CentralPlanService` writes): a `string[]` of registry module keys.
 * Tolerated shapes:
 *  - an object map of registry keys to booleans (`{ orders: true, kds: false }`): a key is
 *    included only when its value is exactly `true`;
 *  - the legacy seed map (`{ locations: 3, devices: 5, kds: true, fiscal: true }`), which
 *    predates the registry and gated only two capabilities. Plans of that era implicitly
 *    included everything else, so a map carrying legacy flags and no registry key means
 *    "every module, minus the ones a flag switches off";
 *  - anything else (`null`, `{}`, a string) means no plan modules.
 */

/** Legacy seed flag -> the registry module it gated. */
const LEGACY_FLAG_MODULES: Readonly<Record<string, ModuleKey>> = {
  kds: 'production',
  fiscal: 'fiscalization',
};

/**
 * Platform plumbing every tenant needs regardless of plan: without `identity` nobody can
 * even load their own session, and tenancy/modules/subscription are what the entitlement
 * machinery itself runs on. The registry has no "core" flag, so the list lives here.
 */
export const CORE_MODULE_KEYS: readonly ModuleKey[] = [
  'identity',
  'tenancy',
  'modules',
  'subscription',
];

const REGISTRY_KEYS = Object.keys(ALL_MODULES) as ModuleKey[];

function isRegistryKey(key: unknown): key is ModuleKey {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(ALL_MODULES, key);
}

/** Registry order, deduplicated — deterministic for views and signed payloads. */
function inRegistryOrder(keys: Iterable<ModuleKey>): ModuleKey[] {
  const set = new Set(keys);
  return REGISTRY_KEYS.filter((k) => set.has(k));
}

/** Normalizes any stored `plans.features` value to the plan's module keys (no core added). */
export function normalizePlanFeatures(features: unknown): ModuleKey[] {
  // Arrays keep the author's order (the plan editor shows it back); only unknowns and
  // duplicates are dropped.
  if (Array.isArray(features)) return [...new Set(features.filter(isRegistryKey))];
  if (features === null || typeof features !== 'object') return [];
  const entries = Object.entries(features as Record<string, unknown>);
  // Only a BOOLEAN value marks a module toggle: the legacy map's `devices: 5` is a device
  // limit that happens to share the `devices` module's name, not a module switch.
  const hasRegistryKey = entries.some(([k, v]) => isRegistryKey(k) && typeof v === 'boolean');
  const legacy = entries.filter(([k]) => Object.prototype.hasOwnProperty.call(LEGACY_FLAG_MODULES, k));

  if (!hasRegistryKey && legacy.length > 0) {
    const switchedOff = new Set(
      legacy.filter(([, v]) => v !== true).map(([k]) => LEGACY_FLAG_MODULES[k])
    );
    return REGISTRY_KEYS.filter((k) => !switchedOff.has(k));
  }

  const included = entries.filter(([k, v]) => isRegistryKey(k) && v === true).map(([k]) => k);
  const legacyOn = legacy.filter(([, v]) => v === true).map(([k]) => LEGACY_FLAG_MODULES[k]);
  return inRegistryOrder([...(included as ModuleKey[]), ...legacyOn]);
}

/** Module keys a tenant on this plan is entitled to: the plan's modules plus the core set. */
export function entitledModuleKeys(features: unknown): ModuleKey[] {
  return inRegistryOrder([...CORE_MODULE_KEYS, ...normalizePlanFeatures(features)]);
}
