import type { SecretsProvider } from './secrets-provider.interface.js';
import { SecretString } from './secret-string.js';

// ─── EnvSecretsProvider ───────────────────────────────────────────────────────
// The DEFAULT provider (ADR-0022): reads straight from process.env, which is
// today's behaviour. Always available — this is what keeps local dev and CI
// unaffected by the existence of the SSM-backed provider, and is this
// environment's own "no live AWS access" fallback (see
// docs/runbooks/production-deployment.md's honesty convention).
export class EnvSecretsProvider implements SecretsProvider {
  private readonly env: Record<string, string | undefined>;

  constructor(env: Record<string, string | undefined> = process.env) {
    this.env = env;
  }

  async get(key: string): Promise<string | undefined> {
    const value = this.env[key];
    return value === undefined ? undefined : value;
  }

  async getMany(keys: string[]): Promise<Record<string, string | undefined>> {
    const result: Record<string, string | undefined> = {};
    for (const key of keys) {
      result[key] = this.env[key];
    }
    return result;
  }

  /**
   * Convenience for callers that want the redaction-by-default wrapper
   * directly rather than merging raw strings into process.env themselves.
   * Not part of the SecretsProvider interface (get/getMany return plain
   * strings, matching the ADR's interface shape) — this is an
   * EnvSecretsProvider-specific helper.
   */
  async getManyAsSecrets(keys: string[]): Promise<Record<string, SecretString | undefined>> {
    const raw = await this.getMany(keys);
    const wrapped: Record<string, SecretString | undefined> = {};
    for (const [key, value] of Object.entries(raw)) {
      wrapped[key] = value === undefined ? undefined : new SecretString(value);
    }
    return wrapped;
  }
}
