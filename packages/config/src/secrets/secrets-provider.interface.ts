// ─── SecretsProvider ──────────────────────────────────────────────────────────
// ADR-0022: Runtime Secrets Manager.
//
// Read-only at runtime by design: writing/rotating a secret is an infra/
// operator action via Terraform or the AWS console/CLI, NOT an application
// code path — this mirrors how the entitlement signing key is already
// managed (ADR-0009/ADR-0019), not a new pattern invented here.
//
// Generic on purpose: this interface, and every implementation of it, must
// stay usable by cloud-api, cloud-worker and site-gateway alike. No
// cloud-api-specific assumption (config shape, key naming beyond the shared
// SSM path scheme, NestJS types) belongs in this file or its implementations.
export interface SecretsProvider {
  /**
   * Resolve a single secret by key. Returns undefined when the key does not
   * exist in the backing store — this is a normal, expected outcome (e.g. an
   * optional secret that was never set), not an error. Callers that require
   * the value decide what "missing" means for them (see the fail-fast
   * convention in each service's bootstrap).
   */
  get(key: string): Promise<string | undefined>;

  /**
   * Resolve several secrets in one call. Implementations should batch this
   * against the backend where the backend supports it (e.g. SSM's
   * GetParameters) rather than issuing one round trip per key.
   */
  getMany(keys: string[]): Promise<Record<string, string | undefined>>;
}
