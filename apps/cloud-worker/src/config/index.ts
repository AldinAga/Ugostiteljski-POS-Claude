import { config } from 'dotenv';
import { z } from 'zod';

// Load environment variables
config();

/**
 * Environment configuration schema
 */
const envSchema = z.object({
  // Redis Configuration
  // REDIS_URL is the platform-standard connection string (redis://user:pass@host:port/db)
  REDIS_URL: z.string().optional(),
  REDIS_HOST: z.string().default('localhost'),
  REDIS_PORT: z.coerce.number().default(6379),
  REDIS_PASSWORD: z.string().optional(),
  REDIS_DB: z.coerce.number().default(0),
  REDIS_KEY_PREFIX: z.string().default('pos:'),

  // Health Server Configuration
  HEALTH_PORT: z.coerce.number().default(8081),

  // Worker Configuration
  WORKER_CONCURRENCY: z.coerce.number().default(5),
  WORKER_MAX_ATTEMPTS: z.coerce.number().default(3),
  WORKER_BACKOFF_MS: z.coerce.number().default(1000),
  WORKER_BACKOFF_MAX_MS: z.coerce.number().default(30000),

  // Queue Configuration
  QUEUE_PREFIX: z.string().default('ugpos:jobs:'),
  DEAD_LETTER_QUEUE_MAX_SIZE: z.coerce.number().default(10000),

  // Logging
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  LOG_PRETTY: z.coerce.boolean().default(true),

  // Environment
  NODE_ENV: z.enum(['development', 'staging', 'production']).default('development'),
});

/**
 * Parsed environment configuration
 */
export const env = envSchema.parse(process.env);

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
 * Redis connection configuration
 */
export const redisConfig = {
  host: redisUrlOpts?.host ?? env.REDIS_HOST,
  port: redisUrlOpts?.port ?? env.REDIS_PORT,
  password: redisUrlOpts?.password ?? env.REDIS_PASSWORD ?? undefined,
  db: redisUrlOpts?.db ?? env.REDIS_DB,
  username: redisUrlOpts?.username,
  keyPrefix: env.REDIS_KEY_PREFIX,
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
 * Queue names
 */
export const QUEUE_NAMES = {
  OUTBOX_PUBLISHER: 'outbox-publisher',
  SYNC: 'sync',
  ENTITLEMENT_REFRESH: 'entitlement-refresh',
  NOTIFICATION: 'notification',
  ANALYTICS: 'analytics',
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
  ENTITLEMENT_REFRESH: 'entitlement:refresh',
  NOTIFICATION_SEND: 'notification:send',
  NOTIFICATION_EMAIL: 'notification:email',
  NOTIFICATION_PUSH: 'notification:push',
  ANALYTICS_AGGREGATE: 'analytics:aggregate',
  ANALYTICS_DAILY_SALES: 'analytics:daily-sales',
  ANALYTICS_TOP_PRODUCTS: 'analytics:top-products',
  ANALYTICS_SALES_OVERVIEW: 'analytics:sales-overview',
  ANALYTICS_CATEGORY_SALES: 'analytics:category-sales',
} as const;
