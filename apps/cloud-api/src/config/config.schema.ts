import { Logger } from '@nestjs/common';
import { parseDemoMailAllowlist } from '@pos/contracts';
import { z } from 'zod';
import { assertNoStagingSettingsInProduction } from './production-guard';

const proxyIdentityAppSchema = z
  .object({
    identity: z.string().min(1).optional(),
    origin: z.string().url().optional(),
  })
  .refine((value) => !value.identity || Boolean(value.origin), {
    message: 'A configured proxy identity must have its own expected browser origin',
    path: ['origin'],
  });

export const configSchema = z.object({
  appEnv: z.enum(['development', 'staging', 'production', 'test']).default('development'),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  publicBaseUrl: z.string().url().default('http://localhost:3000'),
  port: z.number().int().min(1).max(65535).default(3000),
  // Reverse proxies in front of the API whose X-Forwarded-For is believed (main.ts). 0 = none.
  trustProxyHops: z.number().int().min(0).max(10).default(0),

  // Explicit CORS allowlist. Reflecting `origin: true` (any origin) together
  // with `credentials: true` is a CORS misconfiguration — this must be a
  // concrete list of trusted frontend origins. The dev default covers the
  // local dev ports of admin-web (3001), pos-web (3000) and kds-web (3003). PRODUCTION MUST SET CORS_ORIGINS EXPLICITLY
  // to the real deployed frontend origin(s) — the dev default is not safe
  // for production use.
  corsOrigins: z
    .array(z.string())
    .default(['http://localhost:3000', 'http://localhost:3001', 'http://localhost:3003']),

  database: z.object({
    url: z.string().min(1),
    poolSize: z.number().int().min(1).default(10),
  }),

  redis: z.object({
    url: z.string().optional(),
    enabled: z.boolean().default(false),
  }),

  build: z.object({
    version: z.string().default('0.0.1'),
    commit: z.string().default('local'),
    timestamp: z.string().default(() => new Date().toISOString()),
  }),

  // Tenant-employee JWT signing (AuthModule). READ THIS BEFORE CHANGING:
  //
  // The real enforcement for `secret` is NOT here — it's the module-level
  // fail-fast in modules/auth/auth.module.ts. That ordering is deliberate
  // and cannot be inverted: AppModule's `imports: [...]` array evaluates
  // AuthModule at import time, which is strictly BEFORE ConfigModule.forRoot's
  // validate() ever runs. A `.min(1)` here would therefore fire second, and
  // only in production would it fire at all — the module guard already refused
  // to boot by then.
  //
  // So `secret` is `.optional()` on purpose: making it required would break
  // local dev, CI and the e2e suites (which legitimately run with no
  // JWT_SECRET and APP_ENV=test), while adding nothing in production. What it
  // buys by being listed at all is visibility — the key is now part of the
  // declared config surface rather than an undeclared `process.env` read, so
  // .env.example and this schema can be diffed against each other.
  jwt: z.object({
    secret: z.string().min(1).optional(),
    // Access-token lifetime. Consumers (AuthModule's signOptions,
    // AuthTokenService) read process.env directly for the reason above; this
    // entry validates the value is a sane positive integer rather than
    // silently coercing e.g. "900s" or "abc" to NaN.
    accessTtlSeconds: z.number().int().positive().default(900),
  }),

  csrf: z.object({
    secret: z.string().min(1),
  }),

  // Signs the table token embedded in a printed QR code (GET /tables/:id/qr-token) and verifies
  // it on redemption (POST /guest/session) -- see guest.service.ts. Deliberately its own secret,
  // not csrf.secret: the two protect different things (CSRF defends an authenticated session's
  // cookie; this proves "this request really came from scanning THIS table's QR code"), and
  // rotating one must not silently invalidate the other.
  guestQr: z.object({
    secret: z.string().min(1),
  }),

  // Key of the HMAC that makes a PIN searchable (employees.pin_lookup), so that PIN-only login can
  // find the one employee a PIN belongs to. REQUIRED, no default, in every environment: a built-in
  // key would sit in source control and let anyone who reads a database dump brute-force every
  // 4-6 digit PIN offline. Create it once and never change it -- rotating it orphans every stored
  // lookup, and PINs cannot be re-derived from their hashes, so every employee would have to set
  // theirs again.
  pinLookup: z.object({
    key: z
      // zod 4 replaced `required_error` with `error`; only a missing value gets this message.
      .string({
        error: (issue) =>
          issue.input === undefined
            ? 'PIN_LOOKUP_KEY is required (at least 32 characters)'
            : undefined,
      })
      .min(32, 'PIN_LOOKUP_KEY must be at least 32 characters'),
  }),

  // Wolt/Glovo credentials themselves are NOT here: each restaurant owner enters their own
  // through admin-web's Settings page (modules/delivery/delivery-settings.*), encrypted at
  // rest with DeliverySecretEncryptionService — there is no global fallback credential,
  // since every tenant has its own separate contract with each platform. The only
  // delivery-related env var is DELIVERY_SECRET_ENCRYPTION_KEY, read directly from
  // process.env by that service (same pattern as TURNSTILE_SITE_KEY/TURNSTILE_SECRET and
  // LOGIN_BACKGROUND_URL, read by modules/platform), not through this schema.

  auth: z.object({
    omitTokenFromLoginBodyEnabled: z.boolean().default(false),
    // The old {tenantId, employeeCode, pin} login on POST /employees/verify-pin. A paired till logs
    // in by PIN alone; this keeps the legacy path for local development and the suites that still
    // exercise it. Off by default so a production cloud never offers a guessable code+PIN login.
    legacyPinLoginEnabled: z.boolean().default(false),
  }),

  proxyIdentity: z.object({
    enforcementEnabled: z.boolean().default(false),
    posWeb: proxyIdentityAppSchema,
    kdsWeb: proxyIdentityAppSchema,
    adminWeb: proxyIdentityAppSchema,
  }),

  // Signs employee assertions (void / payment authorisations the site gateway verifies offline).
  // A key of its own: the old entitlement (licence) key was retired with POS's own central admin
  // -- licences now come from Centralni admin -- and assertions never shared it. Empty when
  // unset; production refuses to start without it (bootstrap/resolve-secrets.ts) and the signer
  // answers 503 rather than falling back to another key.
  employeeAssertion: z.object({
    privateKey: z.string(),
    keyId: z.string().min(1),
  }),

  // S3-compatible object storage (AWS S3, MinIO, Backblaze B2, DigitalOcean
  // Spaces, Cloudflare R2, etc. — see docs/architecture/deployment-topology.md
  // §2.1, which is explicitly provider-neutral). The whole section is
  // optional at the top level (mirrors the `redis.enabled` pattern above) so
  // cloud-api can still boot in dev/test without object storage configured;
  // when present, every field inside is required. Consumers
  // (ObjectStorageService) must check availability at call time and fail
  // clearly rather than assume it's configured.
  objectStorage: z
    .object({
      endpoint: z.string().min(1),
      region: z.string().min(1),
      bucket: z.string().min(1),
      accessKeyId: z.string().min(1),
      secretAccessKey: z.string().min(1),
      // Required by MinIO/most non-AWS S3-compatible providers; AWS itself
      // works fine with this left false/omitted.
      forcePathStyle: z.boolean().default(false),
    })
    .optional(),

  // Push notification delivery (Phase 6 §23/§49 — Notification Engine).
  // Optional, same shape as `objectStorage`/`redis.enabled`: NotificationsModule
  // must boot and accept in-app notifications without this configured; only
  // the push channel degrades to an honest FAILED delivery (see
  // FcmPushProvider / NoopPushProvider) instead of crashing.
  push: z
    .object({
      // FCM HTTP v1 legacy server key. A real deployment would use a service
      // account + OAuth2, but the legacy server-key API keeps the adapter
      // implementation small while still being a genuine HTTP call to a real
      // provider endpoint (not a stub).
      fcmServerKey: z.string().min(1).optional(),
    })
    .optional(),

  // Client crash reporting (docs/crash-reporting.md, POST /api/v1/telemetry/crash).
  // Disabled by default — PLAN.md B2/C3: the route is unauthenticated and its
  // per-IP rate limiter (see modules/telemetry/crash-throttle.guard.ts) is
  // process-local storage, so it must not go live until the deployment
  // either runs cloud-api single-replica with a stated capacity assumption
  // or has a reverse proxy enforcing the deployment-wide limit with a
  // trustworthy client-IP configuration (see docs/crash-reporting.md, "Enable
  // preconditions"). CrashReportingEnabledGuard reads this and returns 404
  // (not 503) while disabled, matching the contract's documented "404 = not
  // implemented" client behaviour (settled, dropped, no retry storm).
  crashReporting: z.object({
    enabled: z.boolean().default(false),
  }),

  // The one address a DEMO tenant (tenants.is_demo) may e-mail, already validated and
  // lower-cased (parseDemoMailAllowlist). null = demos send no e-mail. An invalid value is
  // logged at startup and treated as null; it never widens the allowance.
  demoMail: z.object({ allowlist: z.string().nullable() }).optional(),
});

export type AppConfig = z.infer<typeof configSchema>;

export interface EnvConfig {
  APP_ENV: string;
  DATABASE_URL: string;
  REDIS_URL?: string;
  LOG_LEVEL: string;
  PUBLIC_BASE_URL: string;
  PORT?: string;
  TRUST_PROXY_HOPS?: string;
  CORS_ORIGINS?: string;
  BUILD_VERSION?: string;
  BUILD_COMMIT?: string;
  BUILD_TIMESTAMP?: string;
  JWT_SECRET?: string;
  JWT_ACCESS_TTL_SECONDS?: string;
  CSRF_SECRET?: string;
  GUEST_QR_SECRET?: string;
  PIN_LOOKUP_KEY?: string;
  AUTH_OMIT_TOKEN_FROM_LOGIN_BODY_ENABLED?: string;
  LEGACY_PIN_LOGIN_ENABLED?: string;
  PROXY_IDENTITY_ENFORCEMENT_ENABLED?: string;
  PROXY_IDENTITY_POS_WEB?: string;
  PROXY_IDENTITY_POS_WEB_ORIGIN?: string;
  PROXY_IDENTITY_KDS_WEB?: string;
  PROXY_IDENTITY_KDS_WEB_ORIGIN?: string;
  PROXY_IDENTITY_ADMIN_WEB?: string;
  PROXY_IDENTITY_ADMIN_WEB_ORIGIN?: string;
  EMPLOYEE_ASSERTION_PRIVATE_KEY?: string;
  EMPLOYEE_ASSERTION_KEY_ID?: string;
  OBJECT_STORAGE_ENDPOINT?: string;
  OBJECT_STORAGE_REGION?: string;
  OBJECT_STORAGE_BUCKET?: string;
  OBJECT_STORAGE_ACCESS_KEY_ID?: string;
  OBJECT_STORAGE_SECRET_ACCESS_KEY?: string;
  OBJECT_STORAGE_FORCE_PATH_STYLE?: string;
  FCM_SERVER_KEY?: string;
  CRASH_REPORTING_ENABLED?: string;
  DEMO_MAIL_ALLOWLIST?: string;
  // Read only by assertNoStagingSettingsInProduction (production-guard.ts).
  NODE_ENV?: string;
  DEMO_ADMIN_TOKEN?: string;
}

export function parseConfig(env: EnvConfig): AppConfig {
  // First, before anything is parsed or logged: a production process must not get this far with
  // staging or demo settings, and the error has to name them, not a zod path.
  assertNoStagingSettingsInProduction(env);

  const demoMail = parseDemoMailAllowlist(env.DEMO_MAIL_ALLOWLIST);
  if (demoMail.problem) new Logger('Config').error(demoMail.problem);

  return configSchema.parse({
    appEnv: env.APP_ENV,
    logLevel: env.LOG_LEVEL,
    publicBaseUrl: env.PUBLIC_BASE_URL,
    port: env.PORT ? parseInt(env.PORT, 10) : 3000,
    trustProxyHops: env.TRUST_PROXY_HOPS ? Number(env.TRUST_PROXY_HOPS) : 0,

    corsOrigins: env.CORS_ORIGINS
      ? env.CORS_ORIGINS.split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined,

    database: {
      url: env.DATABASE_URL,
    },

    redis: {
      url: env.REDIS_URL,
      enabled: !!env.REDIS_URL,
    },

    build: {
      version: env.BUILD_VERSION || '0.0.1',
      commit: env.BUILD_COMMIT || 'local',
      timestamp: env.BUILD_TIMESTAMP || new Date().toISOString(),
    },

    jwt: {
      secret: env.JWT_SECRET || undefined,
      // Number(), not parseInt(): parseInt('15m') === 15 would silently accept
      // a units-suffixed value and reinterpret 15 minutes as 15 SECONDS.
      // Number('15m') is NaN, which the schema rejects loudly.
      accessTtlSeconds: env.JWT_ACCESS_TTL_SECONDS ? Number(env.JWT_ACCESS_TTL_SECONDS) : undefined,
    },

    // Domain-separated HMAC use in CsrfService means this may safely reuse
    // JWT_SECRET, while deployments can rotate it independently if desired.
    csrf: {
      secret:
        env.CSRF_SECRET || env.JWT_SECRET || 'dev-only-insecure-csrf-secret-change-in-production',
    },

    guestQr: {
      secret:
        env.GUEST_QR_SECRET ||
        env.JWT_SECRET ||
        'dev-only-insecure-guest-qr-secret-change-in-production',
    },

    pinLookup: {
      // Undefined stays undefined so the schema's own message names the variable.
      key: env.PIN_LOOKUP_KEY || undefined,
    },

    auth: {
      // Phase 6 is a deliberate, independently deployed compatibility cutoff.
      omitTokenFromLoginBodyEnabled: env.AUTH_OMIT_TOKEN_FROM_LOGIN_BODY_ENABLED === 'true',
      legacyPinLoginEnabled: env.LEGACY_PIN_LOGIN_ENABLED === 'true',
    },

    proxyIdentity: {
      // Phase 1 observes identities without rejecting legacy direct traffic;
      // phase 3 enables the route-class matrix after proxies are confirmed.
      enforcementEnabled: env.PROXY_IDENTITY_ENFORCEMENT_ENABLED === 'true',
      posWeb: {
        identity: env.PROXY_IDENTITY_POS_WEB || undefined,
        origin: env.PROXY_IDENTITY_POS_WEB_ORIGIN || undefined,
      },
      kdsWeb: {
        identity: env.PROXY_IDENTITY_KDS_WEB || undefined,
        origin: env.PROXY_IDENTITY_KDS_WEB_ORIGIN || undefined,
      },
      adminWeb: {
        identity: env.PROXY_IDENTITY_ADMIN_WEB || undefined,
        origin: env.PROXY_IDENTITY_ADMIN_WEB_ORIGIN || undefined,
      },
    },

    employeeAssertion: {
      privateKey: env.EMPLOYEE_ASSERTION_PRIVATE_KEY || '',
      keyId: env.EMPLOYEE_ASSERTION_KEY_ID || 'default',
    },

    // Only build the objectStorage config object when at least one
    // OBJECT_STORAGE_* var is set. Leaving it `undefined` here (rather than
    // an object with empty-string fields) is what lets the top-level
    // `.optional()` in the schema actually skip validation of the required
    // sub-fields when object storage isn't configured — e.g. local dev/test.
    objectStorage:
      env.OBJECT_STORAGE_ENDPOINT ||
      env.OBJECT_STORAGE_BUCKET ||
      env.OBJECT_STORAGE_ACCESS_KEY_ID ||
      env.OBJECT_STORAGE_SECRET_ACCESS_KEY
        ? {
            endpoint: env.OBJECT_STORAGE_ENDPOINT || '',
            region: env.OBJECT_STORAGE_REGION || 'us-east-1',
            bucket: env.OBJECT_STORAGE_BUCKET || '',
            accessKeyId: env.OBJECT_STORAGE_ACCESS_KEY_ID || '',
            secretAccessKey: env.OBJECT_STORAGE_SECRET_ACCESS_KEY || '',
            forcePathStyle: env.OBJECT_STORAGE_FORCE_PATH_STYLE === 'true',
          }
        : undefined,

    push: env.FCM_SERVER_KEY
      ? {
          fcmServerKey: env.FCM_SERVER_KEY,
        }
      : undefined,

    // Explicit opt-in only — see the schema comment above. Any value other
    // than the literal string 'true' (unset included) leaves the route 404ing.
    demoMail: { allowlist: demoMail.address },

    crashReporting: {
      enabled: env.CRASH_REPORTING_ENABLED === 'true',
    },
  });
}
