import { z } from "zod";

// ─── App Environment ──────────────────────────────────────────────────────────

const AppEnv = z.enum(["development", "staging", "production"]);
export type AppEnv = z.infer<typeof AppEnv>;

const LogLevel = z.enum(["debug", "info", "warn", "error"]);
export type LogLevel = z.infer<typeof LogLevel>;

// ─── App Config Schema ────────────────────────────────────────────────────────

export const AppConfigSchema = z.object({
  APP_ENV: AppEnv.default("development"),
  LOG_LEVEL: LogLevel.default("info"),
  SERVICE_NAME: z.string().default("pos-system"),
  SERVICE_VERSION: z.string().optional(),
});
export type AppConfig = z.infer<typeof AppConfigSchema>;

// ─── Database Config Schema ───────────────────────────────────────────────────

export const DatabaseConfigSchema = z.object({
  DATABASE_URL: z.string().url(),
  DATABASE_POOL_MIN: z.coerce.number().min(0).default(2),
  DATABASE_POOL_MAX: z.coerce.number().min(1).default(10),
  DATABASE_SSL: z.coerce.boolean().default(true),
});
export type DatabaseConfig = z.infer<typeof DatabaseConfigSchema>;

// ─── Redis Config Schema ──────────────────────────────────────────────────────

export const RedisConfigSchema = z.object({
  REDIS_URL: z.string().url(),
  REDIS_KEY_PREFIX: z.string().default("pos:"),
  REDIS_MAX_RETRIES: z.coerce.number().min(0).default(3),
});
export type RedisConfig = z.infer<typeof RedisConfigSchema>;

// ─── API Config Schema ────────────────────────────────────────────────────────

export const ApiConfigSchema = z.object({
  API_BASE_URL: z.string().url(),
  API_TIMEOUT_MS: z.coerce.number().min(1000).default(30000),
  API_RETRY_ATTEMPTS: z.coerce.number().min(0).default(3),
  CORS_ORIGIN: z.string().default("*"),
});
export type ApiConfig = z.infer<typeof ApiConfigSchema>;

// ─── Auth Config Schema ───────────────────────────────────────────────────────

export const AuthConfigSchema = z.object({
  JWT_SECRET: z.string().min(16),
  JWT_EXPIRES_IN: z.string().default("24h"),
  REFRESH_TOKEN_EXPIRES_IN: z.string().default("7d"),
  AUTH_ISSUER: z.string().default("pos-system"),
  SESSION_TIMEOUT_MS: z.coerce.number().min(60000).default(28800000), // 8h
});
export type AuthConfig = z.infer<typeof AuthConfigSchema>;

// ─── Feature Flags Schema ─────────────────────────────────────────────────────

export const FeatureFlagsSchema = z.object({
  FEATURE_ONLINE_ORDERS: z.coerce.boolean().default(false),
  FEATURE_KDS: z.coerce.boolean().default(false),
  FEATURE_OWNER_MOBILE: z.coerce.boolean().default(false),
  FEATURE_INVENTORY: z.coerce.boolean().default(false),
  FEATURE_REPORTS: z.coerce.boolean().default(true),
});
export type FeatureFlags = z.infer<typeof FeatureFlagsSchema>;

// ─── Full Environment Schema (Node.js servers) ────────────────────────────────

export const NodeEnvSchema = z
  .object({})
  .merge(AppConfigSchema)
  .merge(DatabaseConfigSchema)
  .merge(RedisConfigSchema)
  .merge(ApiConfigSchema)
  .merge(AuthConfigSchema)
  .merge(FeatureFlagsSchema);
export type NodeEnv = z.infer<typeof NodeEnvSchema>;

// ─── Browser Environment Schema ───────────────────────────────────────────────

export const BrowserEnvSchema = z
  .object({})
  .merge(AppConfigSchema)
  .merge(ApiConfigSchema)
  .merge(FeatureFlagsSchema);
export type BrowserEnv = z.infer<typeof BrowserEnvSchema>;

// ─── React Native Environment Schema ──────────────────────────────────────────

export const ReactNativeEnvSchema = z
  .object({})
  .merge(AppConfigSchema)
  .merge(ApiConfigSchema)
  .merge(FeatureFlagsSchema)
  .extend({
    MOBILE_BUILD_VARIANT: z.enum(["debug", "release"]).default("debug"),
  });
export type ReactNativeEnv = z.infer<typeof ReactNativeEnvSchema>;

// ─── Schema Registry ──────────────────────────────────────────────────────────

export const Schemas = {
  node: NodeEnvSchema,
  browser: BrowserEnvSchema,
  "react-native": ReactNativeEnvSchema,
} as const;

export type Platform = keyof typeof Schemas;
