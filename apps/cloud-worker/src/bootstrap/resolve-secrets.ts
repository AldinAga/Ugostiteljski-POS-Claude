// ADR-0022 secrets wiring — cloud-worker's side. cloud-api is the reference
// implementation (apps/cloud-api/src/bootstrap/resolve-secrets.ts); this
// follows the same shape, adapted to what this service needs.
//
// Split out from bootstrap.ts (the actual entrypoint) so this resolution
// logic is unit-testable on its own — importing bootstrap.ts directly would
// trigger its IIFE, which dynamically imports index.ts and boots the whole
// worker (Redis connection, queues) as a side effect of the import, which is
// not what a unit test of "does this merge secrets correctly" wants.
import { createSecretsProvider } from '@pos/config';

// The true secrets this service needs. REDIS_URL/DATABASE_URL are already
// `.optional()` in envSchema (this worker degrades gracefully without either
// — see config/index.ts's own "optional external dependency" comments), so
// nothing here is added to a fail-fast required set: resolving what's
// available and letting the existing optional/default handling in envSchema
// decide what's actually needed is the correct behaviour for a service whose
// own design already treats these as soft dependencies.
export const SECRET_KEYS = [
  'DATABASE_URL',
  'REDIS_URL',
  'REDIS_PASSWORD',
  'EXPO_ACCESS_TOKEN',
  'EMAIL_API_TOKEN',
] as const;

export async function resolveWorkerSecrets(): Promise<void> {
  const project = process.env.SECRETS_PROJECT || 'pos-system';
  const environment = process.env.SECRETS_ENVIRONMENT || process.env.NODE_ENV || 'development';

  const provider = createSecretsProvider({ ssm: { project, environment } });
  const resolved = await provider.getMany([...SECRET_KEYS]);

  for (const [key, value] of Object.entries(resolved)) {
    if (value === undefined) continue;
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}
