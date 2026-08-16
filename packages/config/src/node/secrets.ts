import type { NodeEnv } from "../env.js";

// ─── Secret Source Interface ──────────────────────────────────────────────────

export interface SecretSource {
  /** Get a secret value by key */
  get(key: string): Promise<string | undefined>;
  /** Check if secret exists */
  has(key: string): Promise<boolean>;
  /** Get multiple secrets at once */
  getMany(keys: string[]): Promise<Record<string, string | undefined>>;
}

// ─── Environment Variable Secret Source ───────────────────────────────────────

export class EnvSecretSource implements SecretSource {
  private env: Record<string, string | undefined>;

  constructor(env?: Record<string, string | undefined>) {
    this.env = env ?? process.env;
  }

  async get(key: string): Promise<string | undefined> {
    return this.env[key];
  }

  async has(key: string): Promise<boolean> {
    return key in this.env && this.env[key] !== undefined;
  }

  async getMany(keys: string[]): Promise<Record<string, string | undefined>> {
    const result: Record<string, string | undefined> = {};
    for (const key of keys) {
      result[key] = this.env[key];
    }
    return result;
  }
}

// ─── In-Memory Secret Source (for testing) ────────────────────────────────────

export class MemorySecretSource implements SecretSource {
  private secrets: Map<string, string>;

  constructor(initial?: Record<string, string>) {
    this.secrets = new Map(Object.entries(initial ?? {}));
  }

  set(key: string, value: string): void {
    this.secrets.set(key, value);
  }

  delete(key: string): void {
    this.secrets.delete(key);
  }

  async get(key: string): Promise<string | undefined> {
    return this.secrets.get(key);
  }

  async has(key: string): Promise<boolean> {
    return this.secrets.has(key);
  }

  async getMany(keys: string[]): Promise<Record<string, string | undefined>> {
    const result: Record<string, string | undefined> = {};
    for (const key of keys) {
      const value = this.secrets.get(key);
      if (value !== undefined) {
        result[key] = value;
      }
    }
    return result;
  }
}

// ─── Composite Secret Source (fallback chain) ─────────────────────────────────

export class CompositeSecretSource implements SecretSource {
  private sources: SecretSource[];

  constructor(sources: SecretSource[]) {
    this.sources = sources;
  }

  async get(key: string): Promise<string | undefined> {
    for (const source of this.sources) {
      const value = await source.get(key);
      if (value !== undefined) {
        return value;
      }
    }
    return undefined;
  }

  async has(key: string): Promise<boolean> {
    for (const source of this.sources) {
      if (await source.has(key)) {
        return true;
      }
    }
    return false;
  }

  async getMany(keys: string[]): Promise<Record<string, string | undefined>> {
    const result: Record<string, string | undefined> = {};

    for (const source of this.sources) {
      const values = await source.getMany(keys);
      for (const [key, value] of Object.entries(values)) {
        if (value !== undefined && !(key in result)) {
          result[key] = value;
        }
      }
    }

    return result;
  }
}

// ─── Secret Injection ─────────────────────────────────────────────────────────

export interface SecretInjectionOptions {
  /** Prefix for injected env vars (default: no prefix) */
  prefix?: string;
  /** Override existing values (default: false) */
  override?: boolean;
}

/**
 * Inject secrets into process.env
 */
export async function injectSecrets(
  source: SecretSource,
  keys: string[],
  options?: SecretInjectionOptions
): Promise<void> {
  const secrets = await source.getMany(keys);
  const prefix = options?.prefix ?? "";
  const override = options?.override ?? false;

  for (const [key, value] of Object.entries(secrets)) {
    if (value === undefined) continue;

    const envKey = prefix + key;

    if (override || !(envKey in process.env)) {
      process.env[envKey] = value;
    }
  }
}

// ─── Config with Secrets ──────────────────────────────────────────────────────

export async function loadConfigWithSecrets(
  secretSource: SecretSource,
  secretKeys: string[],
  options?: {
    env?: Record<string, string | undefined>;
    failFast?: boolean;
  }
): Promise<NodeEnv> {
  // First, inject secrets into a copy of env
  const envCopy = { ...(options?.env ?? process.env) };
  const secrets = await secretSource.getMany(secretKeys);

  for (const [key, value] of Object.entries(secrets)) {
    if (value !== undefined) {
      envCopy[key] = value;
    }
  }

  // Then load config with the merged env
  const { loadConfig } = await import("./loader.js");
  return loadConfig({
    env: envCopy,
    failFast: options?.failFast,
  });
}
