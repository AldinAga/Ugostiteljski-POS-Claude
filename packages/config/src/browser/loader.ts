import type { BrowserEnv } from "../env.js";
import { Schemas } from "../env.js";
import { validateConfig, ConfigValidationError } from "../validation.js";

// ─── Browser Config Types ─────────────────────────────────────────────────────

declare global {
  interface Window {
    __POS_CONFIG__?: Record<string, unknown>;
  }
}

// ─── Browser Config Loader ────────────────────────────────────────────────────

export interface BrowserConfigOptions {
  /** Custom env source (defaults to merged window.__POS_CONFIG__ + import.meta.env) */
  env?: Record<string, unknown>;
  /** Fail fast on missing required vars (default: true) */
  failFast?: boolean;
}

let _config: BrowserEnv | null = null;

/**
 * Load and validate browser environment configuration.
 * Reads from window.__POS_CONFIG__ or provided env object.
 */
export function loadConfig(options?: BrowserConfigOptions): BrowserEnv {
  if (_config) {
    return _config;
  }

  const input = options?.env ?? collectBrowserEnv();

  const result = validateConfig(Schemas.browser, input, {
    failFast: options?.failFast ?? true,
    platform: "browser",
  });

  if (!result.success || !result.data) {
    throw new ConfigValidationError(result.errors, "browser");
  }

  _config = result.data;
  return _config;
}

/**
 * Get cached config without re-validating.
 */
export function getConfig(): BrowserEnv {
  if (!_config) {
    throw new Error("Config not loaded. Call loadConfig() first.");
  }
  return _config;
}

/**
 * Clear cached config (useful for testing).
 */
export function clearConfig(): void {
  _config = null;
}

// ─── Browser Env Collection ───────────────────────────────────────────────────

function collectBrowserEnv(): Record<string, unknown> {
  const env: Record<string, unknown> = {};

  // From window.__POS_CONFIG__ (injected at build time or by server)
  if (typeof window !== "undefined" && window.__POS_CONFIG__) {
    Object.assign(env, window.__POS_CONFIG__);
  }

  // From Vite import.meta.env (build-time injection)
  // @ts-expect-error - Vite specific
  if (typeof import.meta !== "undefined" && import.meta.env) {
    // @ts-expect-error - Vite specific
    const metaEnv = import.meta.env as Record<string, unknown>;
    for (const [key, value] of Object.entries(metaEnv)) {
      if (key.startsWith("VITE_") || key.startsWith("POS_")) {
        env[key] = value;
      }
    }
  }

  return env;
}

// ─── Type Guards ──────────────────────────────────────────────────────────────

export function isProduction(config: BrowserEnv): boolean {
  return config.APP_ENV === "production";
}

export function isDevelopment(config: BrowserEnv): boolean {
  return config.APP_ENV === "development";
}

export function isFeatureEnabled(config: BrowserEnv, flag: keyof BrowserEnv): boolean {
  const value = config[flag];
  return typeof value === "boolean" && value === true;
}
