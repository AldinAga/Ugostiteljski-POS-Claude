import type { ReactNativeEnv } from '../env.js';
import { Schemas } from '../env.js';
import { validateConfig, ConfigValidationError } from '../validation.js';

// ─── React Native Config Types ────────────────────────────────────────────────

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- ambient global augmentation requires the namespace form
  namespace NodeJS {
    interface ProcessEnv {
      POS_APP_ENV?: string;
      POS_LOG_LEVEL?: string;
      POS_API_BASE_URL?: string;
    }
  }
}

// ─── React Native Config Loader ───────────────────────────────────────────────

export interface ReactNativeConfigOptions {
  /** Custom env source (defaults to process.env) */
  env?: Record<string, string | undefined>;
  /** Fail fast on missing required vars (default: true) */
  failFast?: boolean;
}

let _config: ReactNativeEnv | null = null;

/**
 * Load and validate React Native environment configuration.
 * Reads from process.env or provided env object.
 */
export function loadConfig(options?: ReactNativeConfigOptions): ReactNativeEnv {
  if (_config) {
    return _config;
  }

  const env = options?.env ?? process.env;
  const input = convertEnvToRecord(env);

  const result = validateConfig(Schemas['react-native'], input, {
    failFast: options?.failFast ?? true,
    platform: 'react-native',
  });

  if (!result.success || !result.data) {
    throw new ConfigValidationError(result.errors, 'react-native');
  }

  _config = result.data;
  return _config;
}

/**
 * Get cached config without re-validating.
 */
export function getConfig(): ReactNativeEnv {
  if (!_config) {
    throw new Error('Config not loaded. Call loadConfig() first.');
  }
  return _config;
}

/**
 * Clear cached config (useful for testing).
 */
export function clearConfig(): void {
  _config = null;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function convertEnvToRecord(env: Record<string, string | undefined>): Record<string, unknown> {
  const record: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      record[key] = value;
    }
  }

  return record;
}

// ─── Type Guards ──────────────────────────────────────────────────────────────

export function isProduction(config: ReactNativeEnv): boolean {
  return config.APP_ENV === 'production';
}

export function isDevelopment(config: ReactNativeEnv): boolean {
  return config.APP_ENV === 'development';
}

export function isReleaseBuild(config: ReactNativeEnv): boolean {
  return config.MOBILE_BUILD_VARIANT === 'release';
}

export function isFeatureEnabled(config: ReactNativeEnv, flag: keyof ReactNativeEnv): boolean {
  const value = config[flag];
  return typeof value === 'boolean' && value === true;
}
