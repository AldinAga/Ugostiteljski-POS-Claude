import Constants from 'expo-constants';
import { assertProductionConfig } from './productionConfig';

/**
 * Runtime configuration for owner-mobile. A two-tier lookup:
 *
 *   1. `EXPO_PUBLIC_*` env vars (inlined by Metro at build time, the modern
 *      Expo SDK 49+ mechanism) — used for local dev / CI overrides.
 *   2. `expo.extra.*` from app.config.ts — used for values baked into an EAS
 *      build profile.
 *
 * There is deliberately no tenant here: the owner's tenant comes from
 * POST /auth/login/discover at sign-in, not from the build.
 */

const extra = (Constants.expoConfig?.extra ?? {}) as Record<string, unknown>;

function fromExtra(key: string): string {
  const value = extra[key];
  return typeof value === 'string' ? value : '';
}

/**
 * Feature flags: off unless explicitly enabled. Smallest mechanism that works with Metro:
 * EXPO_PUBLIC_FEATURE_<NAME>=true at build time, or expo.extra.feature<Name>="true" in an EAS profile.
 */
const flag = (env: string | undefined, extraKey: string) =>
  env === 'true' || fromExtra(extraKey) === 'true';

// Produkcija: srušimo bundle na startu umesto tihog localhost fallback-a. Metro inline-uje samo
// doslovne process.env.EXPO_PUBLIC_* pristupe, pa ih navodimo eksplicitno.
assertProductionConfig(
  {
    EXPO_PUBLIC_APP_ENV: process.env.EXPO_PUBLIC_APP_ENV,
    EXPO_PUBLIC_EAS_PROJECT_ID: process.env.EXPO_PUBLIC_EAS_PROJECT_ID,
    EXPO_PUBLIC_WEB_BUILD: process.env.EXPO_PUBLIC_WEB_BUILD,
  },
  process.env.EXPO_PUBLIC_API_URL || fromExtra('apiUrl')
);

export const config = {
  features: {
    cogsMargin: flag(process.env.EXPO_PUBLIC_FEATURE_COGS_MARGIN, 'featureCogsMargin'),
    license: flag(process.env.EXPO_PUBLIC_FEATURE_LICENSE, 'featureLicense'),
    push: flag(process.env.EXPO_PUBLIC_FEATURE_PUSH, 'featurePush'),
  },
  api: {
    // cloud-api listens with a global "/api/v1" prefix
    // (apps/cloud-api/src/main.ts -> app.setGlobalPrefix('api/v1')). The old
    // default here omitted the prefix, so every request 404'd.
    baseUrl:
      process.env.EXPO_PUBLIC_API_URL || fromExtra('apiUrl') || 'http://localhost:3000/api/v1',
    timeout: Number(process.env.EXPO_PUBLIC_API_TIMEOUT) || 30000,
  },
} as const;

export type Config = typeof config;
