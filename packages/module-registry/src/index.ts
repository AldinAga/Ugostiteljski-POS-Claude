/**
 * @pos/module-registry
 *
 * Module discovery and lifecycle for the Ugostiteljski POS system (Phase 0).
 *
 * Provides the canonical list of modules, immutable key-based lookups,
 * dependency resolution, config validation, and per-tenant/per-location
 * enablement checks shared across the web, mobile, and edge surfaces.
 */

// Types
export {
  type ModuleKey,
  type ModuleSurface,
  type ModuleStatus,
  type ModuleConfig,
  type ModuleConfigInput,
  type ModuleStatusInfo,
} from './types';

// Registry
export {
  ALL_MODULES,
  MODULE_KEYS,
  getModule,
  getAllModules,
  getModuleDependencies,
} from './registry';

// Manifest published to Centralni admin
export {
  buildPosManifest,
  type ProductManifest,
  type ManifestModule,
  type ManifestLimitType,
} from './manifest';

// Validation
export { ModuleValidationError, validateModuleConfig, assertNoCycles } from './validation';

// Enablement
export {
  type TenantModuleState,
  type LocationModuleState,
  type ModuleEnablementContext,
  moduleToggleState,
  getModuleStatus,
  isModuleEnabled,
} from './enabled';
