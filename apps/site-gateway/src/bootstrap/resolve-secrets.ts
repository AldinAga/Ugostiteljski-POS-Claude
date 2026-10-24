// ADR-0022 secrets wiring — Site Gateway's side. cloud-api is the reference
// implementation (apps/cloud-api/src/bootstrap/resolve-secrets.ts); this
// mirrors its four-step shape (resolve provider, fetch, merge into
// process.env, fail fast) exactly, adapted to what THIS service actually
// reads secrets for.
//
// Imported from the package's root barrel, not '@pos/config/node': matches
// cloud-api's own reasoning (that file's comment) — classic/Node10-style
// resolution in this monorepo's shared tsconfig base cannot always follow
// package.json `exports` subpaths, so the root re-export is the portable
// choice for every consumer, not just cloud-api.
import { createSecretsProvider } from '@pos/config';

// The small, fixed set of true secrets THIS service needs. Unlike cloud-api
// (which owns DB credentials, JWT signing, etc.), the Gateway's sensitive
// values are: the pairing-issued device credential (authenticates every
// heartbeat/sync/update-channel call to cloud-api), the operator bootstrap
// token that gates the FIRST pairing at a fresh site, and the two Ed25519
// TRUST ANCHORS used to verify the licence (the pinned Centralni admin root key set) and update
// manifests. Public keys are not secret in the confidentiality sense, but
// they are still "do not let a misconfigured deploy silently omit this and
// verify nothing" material, so ADR-0022's provider is the right place to
// source them from too, not just true secrets.
const SECRET_KEYS = [
  'DEVICE_CREDENTIAL',
  'GATEWAY_ADMIN_TOKEN',
  'CENTRAL_ADMIN_ROOT_KEYSET',
  'EMPLOYEE_ASSERTION_PUBLIC_KEY',
  'UPDATE_TRUSTED_PUBLIC_KEY',
] as const;

/**
 * Resolves the Gateway's secrets via the ADR-0022 SecretsProvider (SSM or
 * env, per SECRETS_PROVIDER) and merges them into process.env so
 * config/index.ts's loadConfig() (called immediately after this) picks them
 * up exactly as it does today via env-schema.
 *
 * Deliberately does NOT fail-fast on any of these being missing: every one
 * of them already has a documented, intentional "stays off" behaviour
 * elsewhere in this codebase when absent (DEVICE_CREDENTIAL/heartbeat and
 * update workers both log a warning and simply don't start;
 * GATEWAY_ADMIN_TOKEN unset means the pairing-bootstrap route is
 * unavailable, itself a deliberate fail-closed default per its own config
 * comment). A brand-new, never-yet-paired Gateway legitimately has none of
 * these set — refusing to boot at all would make first-time setup
 * impossible, which is a worse failure mode than the existing
 * per-component "off until configured" gating this function preserves.
 */
export async function resolveGatewaySecrets(): Promise<void> {
  const project = process.env.SECRETS_PROJECT || 'pos-system';
  const environment = process.env.SECRETS_ENVIRONMENT || process.env.NODE_ENV || 'development';

  const provider = createSecretsProvider({ ssm: { project, environment } });
  const resolved = await provider.getMany([...SECRET_KEYS]);

  for (const [key, value] of Object.entries(resolved)) {
    if (value === undefined) continue;
    // An operator-set env var takes precedence over the secrets backend —
    // same override semantics as cloud-api's resolveRequiredSecrets.
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}
