import { z } from 'zod';

export const configSchema = z.object({
  appEnv: z.enum(['development', 'staging', 'production', 'test']).default('development'),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  publicBaseUrl: z.string().url().default('http://localhost:3000'),
  port: z.number().int().min(1).max(65535).default(3000),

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

  entitlement: z.object({
    privateKey: z.string().min(1),
    keyId: z.string().min(1),
    publicKey: z.string().min(1),
    algorithm: z.enum(['Ed25519']).default('Ed25519'),
  }),
});

export type AppConfig = z.infer<typeof configSchema>;

export interface EnvConfig {
  APP_ENV: string;
  DATABASE_URL: string;
  REDIS_URL?: string;
  LOG_LEVEL: string;
  PUBLIC_BASE_URL: string;
  PORT?: string;
  BUILD_VERSION?: string;
  BUILD_COMMIT?: string;
  BUILD_TIMESTAMP?: string;
  ENTITLEMENT_PRIVATE_KEY?: string;
  ENTITLEMENT_KEY_ID?: string;
  ENTITLEMENT_KEY_PUBLIC?: string;
}

export function parseConfig(env: EnvConfig): AppConfig {
  return configSchema.parse({
    appEnv: env.APP_ENV,
    logLevel: env.LOG_LEVEL,
    publicBaseUrl: env.PUBLIC_BASE_URL,
    port: env.PORT ? parseInt(env.PORT, 10) : 3000,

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

    entitlement: {
      privateKey: env.ENTITLEMENT_PRIVATE_KEY || '',
      keyId: env.ENTITLEMENT_KEY_ID || 'default',
      publicKey: env.ENTITLEMENT_KEY_PUBLIC || '',
    },
  });
}
