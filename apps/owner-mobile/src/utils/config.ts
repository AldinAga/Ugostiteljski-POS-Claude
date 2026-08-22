import Constants from 'expo-constants';

/**
 * Runtime configuration for owner-mobile.
 *
 * Mirrors the single-tenant-per-install convention already established in
 * apps/pos-web (see apps/pos-web/src/utils/config.ts, `VITE_DEFAULT_TENANT_ID`).
 * The Expo-appropriate equivalent is a two-tier lookup:
 *
 *   1. `EXPO_PUBLIC_*` env vars (inlined by Metro at build time, the modern
 *      Expo SDK 49+ mechanism) — used for local dev / CI overrides.
 *   2. `expo.extra.*` in app.json — used for values baked into an EAS build
 *      profile. `expo-constants` is already a dependency and is already read
 *      for `extra.eas.projectId` in src/hooks/usePushNotifications.ts.
 *
 * Nothing is invented here: both mechanisms already exist in this app.
 */

const extra = (Constants.expoConfig?.extra ?? {}) as Record<string, unknown>;

function fromExtra(key: string): string {
  const value = extra[key];
  return typeof value === 'string' ? value : '';
}

export const config = {
  api: {
    // cloud-api listens with a global "/api/v1" prefix
    // (apps/cloud-api/src/main.ts -> app.setGlobalPrefix('api/v1')). The old
    // default here omitted the prefix, so every request 404'd.
    baseUrl:
      process.env.EXPO_PUBLIC_API_URL ||
      fromExtra('apiUrl') ||
      'http://localhost:3000/api/v1',
    timeout: Number(process.env.EXPO_PUBLIC_API_TIMEOUT) || 30000,
  },
  tenant: {
    /**
     * Single hardcoded tenant per install — cloud-api's `LoginDto` requires a
     * `tenantId` (@IsUUID, apps/cloud-api/src/modules/auth/auth.dto.ts) and
     * there is no tenant-discovery endpoint, so the owner's tenant must be
     * provisioned into the build. Same trade-off pos-web already makes.
     *
     * Empty string means "not configured" — login fails fast with an operator
     * message instead of sending an invalid body the API would 400 anyway.
     */
    defaultTenantId:
      process.env.EXPO_PUBLIC_DEFAULT_TENANT_ID || fromExtra('defaultTenantId'),
  },
} as const;

export type Config = typeof config;
