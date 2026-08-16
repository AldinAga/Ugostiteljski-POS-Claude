import type { NodeEnv } from "../env.js";
import { Schemas } from "../env.js";
import { validateConfig, ConfigValidationError } from "../validation.js";

// ─── Node.js Config Loader ────────────────────────────────────────────────────

export interface NodeConfigOptions {
  /** Custom env source (defaults to process.env) */
  env?: Record<string, string | undefined>;
  /** Fail fast on missing required vars (default: true) */
  failFast?: boolean;
}

let _config: NodeEnv | null = null;

/**
 * Load and validate Node.js environment configuration.
 * Caches the result for subsequent calls.
 */
export function loadConfig(options?: NodeConfigOptions): NodeEnv {
  if (_config) {
    return _config;
  }

  const env = options?.env ?? process.env;
  const failFast = options?.failFast ?? true;

  const input = convertEnvToRecord(env);

  const result = validateConfig(Schemas.node, input, {
    failFast,
    platform: "node",
  });

  if (!result.success || !result.data) {
    throw new ConfigValidationError(result.errors, "node");
  }

  _config = result.data;
  return _config;
}

/**
 * Get cached config without re-validating.
 * Throws if config not loaded yet.
 */
export function getConfig(): NodeEnv {
  if (!_config) {
    throw new Error(
      "Config not loaded. Call loadConfig() first, or use loadConfig() to get the config."
    );
  }
  return _config;
}

/**
 * Clear cached config (useful for testing).
 */
export function clearConfig(): void {
  _config = null;
}

/**
 * Reload config from environment.
 */
export function reloadConfig(options?: NodeConfigOptions): NodeEnv {
  clearConfig();
  return loadConfig(options);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function convertEnvToRecord(
  env: Record<string, string | undefined>
): Record<string, unknown> {
  const record: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      record[key] = value;
    }
  }

  return record;
}

// ─── Type Guards ──────────────────────────────────────────────────────────────

export function isProduction(config: NodeEnv): boolean {
  return config.APP_ENV === "production";
}

export function isStaging(config: NodeEnv): boolean {
  return config.APP_ENV === "staging";
}

export function isDevelopment(config: NodeEnv): boolean {
  return config.APP_ENV === "development";
}

export function isFeatureEnabled(config: NodeEnv, flag: keyof NodeEnv): boolean {
  const value = config[flag];
  return typeof value === "boolean" && value === true;
}
