export const config = {
  api: {
    baseUrl: import.meta.env.VITE_API_BASE_URL || 'http://localhost:8080/api',
    timeout: Number(import.meta.env.VITE_API_TIMEOUT) || 30000,
  },
  tenant: {
    // Single hardcoded tenant for this round — no terminal-side tenant
    // selection UI exists yet. See VITE_DEFAULT_TENANT_ID in .env.example.
    defaultTenantId: import.meta.env.VITE_DEFAULT_TENANT_ID || '',
  },
  app: {
    name: import.meta.env.VITE_APP_NAME || 'Ugostiteljski POS',
    version: import.meta.env.VITE_APP_VERSION || '0.1.0',
  },
  features: {
    offlineMode: import.meta.env.VITE_ENABLE_OFFLINE_MODE === 'true',
    debugMode: import.meta.env.VITE_ENABLE_DEBUG_MODE === 'true',
  },
  theme: {
    default: import.meta.env.VITE_DEFAULT_THEME || 'dark',
    brand: import.meta.env.VITE_BRAND_NAME || 'default',
  },
} as const

export type Config = typeof config
