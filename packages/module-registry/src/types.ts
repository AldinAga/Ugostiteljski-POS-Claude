/**
 * Module Registry Types
 *
 * Core types for module definitions and lifecycle status.
 * Module UI names are mutable; keys are immutable and stable across the system.
 */

/**
 * Canonical module keys for the Ugostiteljski POS system.
 *
 * These are stable identifiers used across tenant config, entitlements,
 * surfaces, and events. The display name (ModuleConfig.name) may change,
 * but a key never changes.
 */
export type ModuleKey =
  | 'identity'
  | 'tenancy'
  | 'devices'
  | 'modules'
  | 'subscription'
  | 'catalog'
  | 'orders'
  | 'payments'
  | 'cash'
  | 'receipts'
  | 'production'
  | 'inventory'
  | 'procurement'
  | 'fiscalization'
  | 'analytics'
  | 'notifications'
  | 'audit'
  | 'delivery';

/**
 * Surface where a module can be rendered / executed.
 */
export type ModuleSurface = 'web' | 'mobile' | 'edge';

/**
 * Lifecycle status of a module.
 */
export type ModuleStatus = 'active' | 'disabled' | 'deprecated';

/**
 * Definition of a module in the system.
 *
 * `key` is immutable and used everywhere. `name` is a display label and may be
 * renamed by the UI without affecting behavior.
 */
export interface ModuleConfig {
  /** Immutable stable identifier. Never changes. */
  readonly key: ModuleKey;
  /** Mutable display name shown in the UI. */
  name: string;
  /** Keys of modules this module depends on (must be enabled first). */
  readonly dependencies: readonly ModuleKey[];
  /** Surfaces on which this module is available. */
  readonly surfaces: readonly ModuleSurface[];
  /** Whether the platform operator may enable/disable this module centrally. */
  readonly central_control_allowed: boolean;
  /** Whether a tenant may toggle this module for its own tenancy. */
  readonly tenant_toggle_allowed: boolean;
  /** Whether the module may be overridden per physical location. */
  readonly location_override_allowed: boolean;
}

/**
 * Minimal input accepted by {@link validateModuleConfig} and config
 * consumers (e.g. persisted tenant settings). Keys are still required and
 * treated as the source of truth.
 */
export type ModuleConfigInput = Partial<Omit<ModuleConfig, 'key'>> & {
  readonly key: ModuleKey;
};

/**
 * The module visibility state resolved for a specific tenant + location.
 */
export interface ModuleStatusInfo {
  readonly key: ModuleKey;
  readonly status: ModuleStatus;
  /** Resolved reason for the current status (e.g. disabled centrally). */
  readonly reason: string;
  /** All dependencies that must also be enabled for this module to run. */
  readonly dependencies: readonly ModuleKey[];
  /** True when the module and every dependency are active. */
  readonly enabled: boolean;
}
