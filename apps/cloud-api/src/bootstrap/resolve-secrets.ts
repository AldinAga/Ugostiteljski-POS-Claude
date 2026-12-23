import type { Logger } from '@nestjs/common';
// Imported from the package's root barrel, not '@pos/config/node': that
// subpath relies on package.json `exports`, which apps/cloud-api's tsconfig
// (classic/Node10 module resolution, not NodeNext/bundler) cannot resolve.
// See packages/config/src/index.ts for why this abstraction is re-exported
// there too.
import { createSecretsProvider } from '@pos/config';

// ─── ADR-0022 reference wiring: cloud-api's bootstrap ─────────────────────────
// This is the ONE service wired as the reference implementation (ADR-0022,
// "Startup sequence"). cloud-worker and site-gateway are deliberately left
// unwired — out of scope for this task — but nothing here is cloud-api-
// specific beyond the list of keys and where they land in process.env; the
// same four steps (resolve provider, fetch, merge into process.env, fail
// fast) apply unchanged to either of those services' own bootstrap files.

// The small, fixed set of true secrets this service needs (ADR-0022's
// "Startup sequence" step 2): DB credentials, JWT signing secret, webhook
// secrets and the employee-assertion signing key. Fiscal/payment provider API
// keys are not yet read from process.env anywhere in cloud-api (delivery
// platform credentials are per-tenant and encrypted at rest instead — see
// config.schema.ts's comment above the `auth` block), so there is nothing to
// list for them yet.
const SECRET_KEYS = [
  'DATABASE_URL',
  'JWT_SECRET',
  'CSRF_SECRET',
  'GUEST_QR_SECRET',
  // Keys the employee PIN lookup digest. parseConfig requires it in every environment (no
  // default); it is listed here only so the secrets backend can supply it.
  'PIN_LOOKUP_KEY',
  'EMPLOYEE_ASSERTION_PRIVATE_KEY',
  // Bearer credential for Centralni admin. Optional everywhere: without it the parent link is
  // simply not configured (reported honestly), so it is deliberately not in the required sets.
  'CENTRAL_ADMIN_SERVICE_TOKEN',
] as const;

// Required in every environment: without a database there is nothing to
// serve. The rest (JWT/CSRF/guestQr secrets) have
// documented insecure-but-functional dev fallbacks in config.schema.ts
// (parseConfig) for local dev and the e2e suites, and their own more
// specific fail-fast guards already exist downstream (e.g.
// modules/auth/auth.module.ts for JWT_SECRET in production) — duplicating a
// blanket requirement for all of them here would break those documented dev
// paths. DATABASE_URL has no such fallback anywhere in the codebase.
const ALWAYS_REQUIRED = new Set(['DATABASE_URL']);

// In production, the dev fallbacks above are not acceptable — this is where
// ADR-0022's "fail fast if a required secret is missing" actually bites for
// the values that would otherwise silently fall back to an insecure default.
const REQUIRED_IN_PRODUCTION = new Set([
  'DATABASE_URL',
  'JWT_SECRET',
  'CSRF_SECRET',
  'GUEST_QR_SECRET',
  // Without it every payment/item void on every gateway would be refused at runtime.
  'EMPLOYEE_ASSERTION_PRIVATE_KEY',
]);

/**
 * Resolves this service's secrets via the ADR-0022 SecretsProvider (SSM or
 * env, per SECRETS_PROVIDER) and merges them into process.env so the
 * existing ConfigModule.forRoot/parseConfig Zod validation in app.module.ts
 * picks them up exactly as it does today. Throws — refuses to let the
 * process start — when a secret required for this environment is missing,
 * matching this codebase's "never fake success" convention (CLAUDE.md)
 * applied to secret resolution.
 *
 * Must be called BEFORE NestFactory.create(AppModule): ConfigModule's
 * validate() reads process.env at that point, not later.
 */
export async function resolveRequiredSecrets(logger: Pick<Logger, 'log' | 'error'>): Promise<void> {
  const appEnv = process.env.APP_ENV;
  const project = process.env.SECRETS_PROJECT || 'pos-system';
  const environment = process.env.SECRETS_ENVIRONMENT || appEnv || 'development';

  const provider = createSecretsProvider({
    ssm: { project, environment },
  });

  const resolved = await provider.getMany([...SECRET_KEYS]);

  for (const [key, value] of Object.entries(resolved)) {
    if (value === undefined) continue;
    // Only fill in what process.env does not already have — an operator-set
    // env var (e.g. a locally exported override) takes precedence over the
    // secrets backend, same override semantics as @pos/config/node's
    // existing injectSecrets() helper.
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }

  const isProduction = appEnv === 'production' || process.env.NODE_ENV === 'production';
  const requiredKeys = isProduction ? REQUIRED_IN_PRODUCTION : ALWAYS_REQUIRED;
  const missing = [...requiredKeys].filter((key) => !process.env[key]);

  if (missing.length > 0) {
    const message = `Refusing to start: required secret(s) missing after resolving via SecretsProvider (SECRETS_PROVIDER=${
      process.env.SECRETS_PROVIDER || 'env'
    }): ${missing.join(', ')}`;
    logger.error(message);
    // Fail fast — do not start the process. Same convention as every other
    // "never fake success" provider in this codebase (CLAUDE.md).
    throw new Error(message);
  }

  logger.log(
    `Secrets resolved via SecretsProvider (SECRETS_PROVIDER=${process.env.SECRETS_PROVIDER || 'env'}).`
  );
}
