import { config } from 'dotenv';
import { parseDemoMailAllowlist } from '@pos/contracts';
import { z } from 'zod';
import { assertNoDemoMailInProduction } from './production-guard.js';

// Load environment variables
config();

/**
 * Environment configuration schema.
 *
 * Exported (not just the parsed `env` below) so tests can exercise the
 * cross-field EMAIL_PROVIDER=http validation without mutating process.env
 * and re-importing this module.
 */
export const envSchema = z
  .object({
    // Redis Configuration
    // REDIS_URL is the platform-standard connection string (redis://user:pass@host:port/db)
    REDIS_URL: z.string().optional(),
    REDIS_HOST: z.string().default('localhost'),
    REDIS_PORT: z.coerce.number().default(6379),
    REDIS_PASSWORD: z.string().optional(),
    REDIS_DB: z.coerce.number().default(0),
    // NOTE: deliberately NOT applied as ioredis `keyPrefix` — see redisConfig
    // below. BullMQ namespaces with its own `prefix` option (QUEUE_PREFIX).
    REDIS_KEY_PREFIX: z.string().default('pos:'),

    // Health Server Configuration
    HEALTH_PORT: z.coerce.number().default(8081),

    // Database (OPTIONAL, mirrors the objectStorage/redis "optional external
    // dependency" pattern used by cloud-api). Required for the NotificationWorker
    // to reconcile notification_deliveries rows; without it push jobs cannot be
    // honestly completed and are failed/retried with a clear reason rather than
    // silently reported as sent.
    DATABASE_URL: z.string().optional(),
    DATABASE_POOL_SIZE: z.coerce.number().default(5),

    // Push delivery provider.
    // 'noop'  — default. No credentials/opt-in present: never reports success,
    //            records an honest failure reason on the delivery row.
    // 'expo'  — real Expo Push API (https://exp.host/--/api/v2/push/send). This
    //            is the correct provider because apps/owner-mobile registers
    //            tokens via Notifications.getExpoPushTokenAsync() (i.e.
    //            `ExponentPushToken[...]`), NOT raw FCM/APNs tokens.
    PUSH_PROVIDER: z.enum(['noop', 'expo']).default('noop'),
    EXPO_PUSH_API_URL: z.string().default('https://exp.host/--/api/v2/push/send'),
    /** Expo access token. Required only when the Expo project has "enhanced push
     *  security" enabled; Expo otherwise accepts unauthenticated sends. */
    EXPO_ACCESS_TOKEN: z.string().optional(),
    PUSH_REQUEST_TIMEOUT_MS: z.coerce.number().default(15000),

    // --- Push RECEIPTS (what makes notification_deliveries.status='delivered'
    // reachable). An Expo ticket with status 'ok' only means Expo ACCEPTED the
    // message; the real per-device outcome is published later on a second
    // endpoint. Expo's docs say receipts are retained for ~24h and recommend
    // waiting ~15 minutes before the first poll, which is where these defaults
    // come from: first poll at 15min, then hourly, 12 polls max (~11h) — safely
    // inside the retention window.
    EXPO_PUSH_RECEIPTS_API_URL: z.string().default('https://exp.host/--/api/v2/push/getReceipts'),
    PUSH_RECEIPT_FIRST_DELAY_MS: z.coerce.number().default(15 * 60 * 1000),
    PUSH_RECEIPT_RECHECK_DELAY_MS: z.coerce.number().default(60 * 60 * 1000),
    PUSH_RECEIPT_MAX_CHECKS: z.coerce.number().default(12),

    // Email delivery provider.
    // 'noop' — default. No credentials/opt-in present: never reports success,
    //           records an honest failure reason on the delivery row.
    // 'http' — generic HTTP relay (see http-email.provider.ts). EMAIL_API_URL
    //           and EMAIL_FROM stay .optional() below because they are
    //           genuinely optional under the default 'noop' — plenty of
    //           deployments never send email and must not fail to boot over
    //           it — but selecting 'http' without them is a misconfiguration
    //           that must fail loudly at startup, not at first send; enforced
    //           by the .superRefine() below.
    EMAIL_PROVIDER: z.enum(['noop', 'http']).default('noop'),
    EMAIL_API_URL: z.string().optional(),
    EMAIL_API_TOKEN: z.string().optional(),
    EMAIL_FROM: z.string().optional(),
    EMAIL_REQUEST_TIMEOUT_MS: z.coerce.number().default(15000),

    // Outbound webhook channel. Note how much smaller this is than EMAIL_*, and
    // why: a webhook's destination and signing secret are per-tenant, read from
    // notification_webhook_endpoints and carried on each job, so there is no
    // URL, credential or sender to configure here and nothing to cross-validate
    // in the superRefine below. These two settings only decide whether the
    // channel is switched on and how long a single POST may take.
    //
    // Default 'noop' records honest failures rather than sending, exactly as
    // EMAIL_PROVIDER does.
    //
    // The timeout is shorter than email's 15s on purpose: this call goes to an
    // endpoint operated by the tenant rather than to a relay we chose, so a slow
    // or hanging integration must not hold a worker slot for long. A timeout is
    // classified retryable, so a genuinely slow endpoint still gets its retries.
    WEBHOOK_PROVIDER: z.enum(['noop', 'http']).default('noop'),
    WEBHOOK_REQUEST_TIMEOUT_MS: z.coerce.number().default(10000),

    // Worker Configuration
    WORKER_CONCURRENCY: z.coerce.number().default(5),
    WORKER_MAX_ATTEMPTS: z.coerce.number().default(3),
    WORKER_BACKOFF_MS: z.coerce.number().default(1000),
    WORKER_BACKOFF_MAX_MS: z.coerce.number().default(30000),

    // Queue Configuration
    QUEUE_PREFIX: z.string().default('ugpos:jobs:'),
    DEAD_LETTER_QUEUE_MAX_SIZE: z.coerce.number().default(10000),

    // Crash-report retention (docs/crash-reporting.md, PLAN.md B3). Prunes
    // apps/cloud-api's crash_reports table by last_reported_at (the server
    // receipt clock, not the untrusted client occurredAt). This is the ONLY
    // place this value is configured — cloud-api itself never reads it, since
    // the ingest route only ever writes/advances last_reported_at, it never
    // prunes. Must be a positive integer; validated the same way cloud-api's
    // config.schema.ts validates CRASH_REPORTING_ENABLED (parsed and bounded
    // up front, not trusted at the call site).
    CRASH_REPORT_RETENTION_DAYS: z.coerce.number().int().positive().default(90),

    // Logging
    LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
    LOG_PRETTY: z.coerce.boolean().default(true),

    // Environment
    NODE_ENV: z.enum(['development', 'staging', 'production']).default('development'),
  })
  .superRefine((data, ctx) => {
    // EMAIL_API_URL/EMAIL_FROM are .optional() above (see the comment on
    // EMAIL_PROVIDER) because they are unused, and rightly absent, under the
    // default 'noop'. But EMAIL_PROVIDER=http with either missing would mean
    // HttpEmailProvider only discovers the misconfiguration on the first send,
    // silently failing every email until then — so this refinement rejects
    // that combination at process startup instead, matching the "fail loudly
    // at config parse time" contract of the PUSH_PROVIDER validation.
    if (data.EMAIL_PROVIDER === 'http') {
      if (!data.EMAIL_API_URL) {
        ctx.addIssue({
          code: 'custom',
          message: 'EMAIL_API_URL is required when EMAIL_PROVIDER=http',
          path: ['EMAIL_API_URL'],
        });
      }
      if (!data.EMAIL_FROM) {
        ctx.addIssue({
          code: 'custom',
          message: 'EMAIL_FROM is required when EMAIL_PROVIDER=http',
          path: ['EMAIL_FROM'],
        });
      }
    }
  });

/**
 * Parsed environment configuration
 */
// After dotenv has filled process.env and before anything is parsed: a production worker with a demo
// mail allowlist stops here with a message that names the variable.
assertNoDemoMailInProduction(process.env);

export const env = envSchema.parse(process.env);

/**
 * The one address a demo tenant may e-mail (DEMO_MAIL_ALLOWLIST), validated and canonicalised
 * by the same function cloud-api uses. `allowlist` is null when unset or invalid; `problem`
 * carries the reason for NotificationWorker to log at startup (this module cannot log: the
 * logger imports it).
 */
const demoMail = parseDemoMailAllowlist(process.env.DEMO_MAIL_ALLOWLIST);
export const demoMailConfig = { allowlist: demoMail.address, problem: demoMail.problem };

/**
 * Parse a REDIS_URL into ioredis connection options.
 * Falls back to discrete REDIS_* vars when REDIS_URL is absent.
 */
function parseRedisUrl(url: string | undefined) {
  if (!url) {
    return null;
  }
  try {
    const parsed = new URL(url);
    const db = parsed.pathname ? Number(parsed.pathname.replace('/', '')) : 0;
    return {
      host: parsed.hostname || env.REDIS_HOST,
      port: parsed.port ? Number(parsed.port) : env.REDIS_PORT,
      password: parsed.password || env.REDIS_PASSWORD || undefined,
      db: Number.isNaN(db) ? env.REDIS_DB : db,
      username: parsed.username || undefined,
    };
  } catch {
    return null;
  }
}

const redisUrlOpts = parseRedisUrl(env.REDIS_URL);

/**
 * Redis connection configuration.
 *
 * NO `keyPrefix` here, on purpose. BullMQ >= 5 throws at Queue/Worker
 * construction when handed an ioredis instance that has one
 * ("BullMQ: ioredis does not support ioredis prefixes, use the prefix option
 * instead" — node_modules/bullmq/.../redis-connection.js), which made this
 * process crash on startup before it consumed a single job. Queue namespacing
 * is done with BullMQ's own `prefix` (QUEUE_PREFIX / queueConfig.prefix),
 * which is also what cloud-api's BullMqNotificationQueueProvider passes — the
 * two must agree or producer and consumer write to different Redis keys.
 */
export const redisConfig = {
  host: redisUrlOpts?.host ?? env.REDIS_HOST,
  port: redisUrlOpts?.port ?? env.REDIS_PORT,
  password: redisUrlOpts?.password ?? env.REDIS_PASSWORD ?? undefined,
  db: redisUrlOpts?.db ?? env.REDIS_DB,
  username: redisUrlOpts?.username,
  maxRetriesPerRequest: null, // Required for BullMQ
  enableReadyCheck: false,
};

/**
 * Worker settings
 */
export const workerSettings = {
  concurrency: env.WORKER_CONCURRENCY,
  maxAttempts: env.WORKER_MAX_ATTEMPTS,
  backoff: {
    type: 'exponential' as const,
    delay: env.WORKER_BACKOFF_MS,
    max_delay: env.WORKER_BACKOFF_MAX_MS,
  },
};

/**
 * Queue configuration
 */
export const queueConfig = {
  prefix: env.QUEUE_PREFIX,
  deadLetterQueueMaxSize: env.DEAD_LETTER_QUEUE_MAX_SIZE,
};

/**
 * Database configuration. `enabled` is false when DATABASE_URL is unset — the
 * worker still boots, but any job that needs the DB fails honestly.
 */
export const databaseConfig = {
  enabled: Boolean(env.DATABASE_URL),
  url: env.DATABASE_URL,
  poolSize: env.DATABASE_POOL_SIZE,
};

/**
 * Push delivery configuration.
 */
export const pushConfig = {
  provider: env.PUSH_PROVIDER,
  expoApiUrl: env.EXPO_PUSH_API_URL,
  expoAccessToken: env.EXPO_ACCESS_TOKEN,
  timeoutMs: env.PUSH_REQUEST_TIMEOUT_MS,
  expoReceiptsApiUrl: env.EXPO_PUSH_RECEIPTS_API_URL,
  receiptFirstDelayMs: env.PUSH_RECEIPT_FIRST_DELAY_MS,
  receiptRecheckDelayMs: env.PUSH_RECEIPT_RECHECK_DELAY_MS,
  receiptMaxChecks: env.PUSH_RECEIPT_MAX_CHECKS,
};

/**
 * Email delivery configuration.
 */
export const emailConfig = {
  provider: env.EMAIL_PROVIDER,
  apiUrl: env.EMAIL_API_URL,
  apiToken: env.EMAIL_API_TOKEN,
  from: env.EMAIL_FROM,
  timeoutMs: env.EMAIL_REQUEST_TIMEOUT_MS,
};

export const webhookConfig = {
  provider: env.WEBHOOK_PROVIDER,
  timeoutMs: env.WEBHOOK_REQUEST_TIMEOUT_MS,
};

/**
 * Queue names
 */
export const QUEUE_NAMES = {
  OUTBOX_PUBLISHER: 'outbox-publisher',
  SYNC: 'sync',
  // Replaces the old no-op entitlement-refresh queue: polls the parent's change feed.
  PARENT_FEED: 'parent-feed',
  NOTIFICATION: 'notification',
  // Separate queue, not a second job type on `notification`: createWorker binds
  // ONE processor to a whole queue, so a receipts job landing on `notification`
  // would be handed to NotificationWorker and rejected.
  NOTIFICATION_RECEIPTS: 'notification-receipts',
  ANALYTICS: 'analytics',
  // Its own queue for the same reason as NOTIFICATION_RECEIPTS above.
  CRASH_REPORT_PRUNE: 'crash-report-prune',
  DAILY_SUMMARY: 'daily-summary',
  DEAD_LETTER: 'dead-letter',
} as const;

/**
 * Job types
 */
export const JOB_TYPES = {
  OUTBOX_PUBLISH: 'outbox:publish',
  SYNC_TENANT: 'sync:tenant',
  SYNC_MENU: 'sync:menu',
  SYNC_PRODUCTS: 'sync:products',
  PARENT_FEED_POLL: 'parent-link:feed',
  PARENT_LICENCE_SWEEP: 'parent-link:licence-sweep',
  NOTIFICATION_SEND: 'notification:send',
  NOTIFICATION_EMAIL: 'notification:email',
  NOTIFICATION_PUSH: 'notification:push',
  NOTIFICATION_RECEIPT_CHECK: 'notification:receipt-check',
  ANALYTICS_AGGREGATE: 'analytics:aggregate',
  ANALYTICS_DAILY_SALES: 'analytics:daily-sales',
  ANALYTICS_TOP_PRODUCTS: 'analytics:top-products',
  ANALYTICS_SALES_OVERVIEW: 'analytics:sales-overview',
  ANALYTICS_CATEGORY_SALES: 'analytics:category-sales',
  CRASH_REPORT_PRUNE: 'crash-report:prune',
  DAILY_SUMMARY: 'owner:daily-summary',
} as const;

/**
 * Crash-report retention configuration (PLAN.md B3).
 */
export const crashReportRetentionConfig = {
  retentionDays: env.CRASH_REPORT_RETENTION_DAYS,
};

/**
 * Scheduled owner digest. cloud-worker only triggers it; cloud-api owns the
 * rule engine and the data. Empty values are allowed at boot so an operator
 * who does not want the digest is not forced to set them - the job then fails
 * loudly on every run instead of pretending to succeed.
 */
export const internalJobsConfig = {
  apiUrl: process.env.CLOUD_API_INTERNAL_URL ?? '',
  token: process.env.INTERNAL_JOB_TOKEN ?? '',
};
