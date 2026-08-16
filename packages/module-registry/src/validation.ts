/**
 * Module Config Validation
 *
 * Validates a {@link ModuleConfig} against the canonical registry: the key
 * must be known, all dependencies must exist, surfaces must be valid, and the
 * dependency graph must be acyclic.
 */

import { ALL_MODULES } from './registry';
import { ModuleConfig, ModuleConfigInput, ModuleKey } from './types';

const VALID_SURFACES = ['web', 'mobile', 'edge'] as const;
const VALID_KEYS = Object.keys(ALL_MODULES) as ModuleKey[];

/** Flat array of all valid surface names, for lookup. */
const SURFACE_SET = new Set<string>(VALID_SURFACES);
const KEY_SET = new Set<string>(VALID_KEYS);

/** Error thrown when a module config fails validation. */
export class ModuleValidationError extends Error {
  readonly errors: readonly string[];
  readonly moduleKey: string;

  constructor(moduleKey: string, errors: readonly string[]) {
    super(
      `Invalid module config for "${moduleKey}":\n  - ${errors.join('\n  - ')}`
    );
    this.name = 'ModuleValidationError';
    this.moduleKey = moduleKey;
    this.errors = errors;
  }
}

/**
 * Validates a module config.
 *
 * @param config - the config to validate (may be partial beyond `key`).
 * @param _strict - reserved for future strict-vs-lenient mode; currently both
 *   modes behave identically. Kept as a parameter to avoid a breaking change
 *   when the distinction ships.
 * @throws {@link ModuleValidationError} when the config is invalid.
 */
export function validateModuleConfig(
  config: ModuleConfigInput,
  _strict = true
): asserts config is ModuleConfig {
  const errors: string[] = [];

  // The key is the source of truth and must reference a known module.
  if (!KEY_SET.has(config.key)) {
    errors.push(`unknown module key "${config.key}"`);
  }

  if (config.name !== undefined && config.name.trim().length === 0) {
    errors.push('name must not be empty');
  }

  if (config.surfaces !== undefined) {
    for (const surface of config.surfaces) {
      if (!SURFACE_SET.has(surface)) {
        errors.push(`invalid surface "${surface}"`);
      }
    }
  }

  if (config.dependencies !== undefined) {
    for (const dep of config.dependencies) {
      if (!KEY_SET.has(dep)) {
        errors.push(`unknown dependency "${dep}"`);
      }
    }
  }

  // A module that depends on itself is trivially a cycle.
  if (config.dependencies?.includes(config.key)) {
    errors.push('module cannot depend on itself');
  }

  if (errors.length > 0) {
    throw new ModuleValidationError(config.key, errors);
  }
}

/**
 * Validates that the entire dependency graph is acyclic.
 *
 * Runs a DFS over `ALL_MODULES`. Throws when a cycle is detected so a
 * malformed registry fails loudly at load rather than silently at runtime.
 */
export function assertNoCycles(): void {
  const state = new Map<ModuleKey, 'visiting' | 'visited'>();
  const stack: ModuleKey[] = [];

  const visit = (key: ModuleKey): void => {
    const s = state.get(key);
    if (s === 'visited') return;
    if (s === 'visiting') {
      throw new ModuleValidationError(key, [
        `dependency cycle detected: ${[...stack, key].join(' -> ')}`,
      ]);
    }

    state.set(key, 'visiting');
    stack.push(key);
    for (const dep of ALL_MODULES[key].dependencies) {
      visit(dep);
    }
    stack.pop();
    state.set(key, 'visited');
  };

  for (const key of VALID_KEYS) {
    visit(key);
  }
}
