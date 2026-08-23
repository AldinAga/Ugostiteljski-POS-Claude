export const config = {
  api: {
    // cloud-api listens on port 3000 with a global "/api/v1" prefix (see
    // apps/cloud-api/src/main.ts) — not a separate service on 8080.
    baseUrl: import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000/api/v1',
    timeout: Number(import.meta.env.VITE_API_TIMEOUT) || 30000,
  },
  gateway: {
    // Site Gateway runs locally at the restaurant (see apps/site-gateway/src/config,
    // PORT default 3100) — printing and fiscalization go through it, not cloud-api.
    baseUrl: import.meta.env.VITE_GATEWAY_BASE_URL || 'http://localhost:3100',
    timeout: Number(import.meta.env.VITE_GATEWAY_TIMEOUT) || 15000,
  },
  ws: {
    // Reuses cloud-api's existing KdsGateway (apps/cloud-api/src/modules/kds/kds.gateway.ts,
    // path /ws/kds, same HTTP port as the REST API) — POS only opens an
    // `order-ready:subscribe` channel on it for "order ready for pickup"
    // notifications; it is not a KDS board client. Empty string disables the
    // feature (no toast, no connection attempt) rather than failing loudly —
    // this is a convenience notification, not a correctness dependency.
    url: import.meta.env.VITE_WS_URL || '',
  },
  tenant: {
    // Single hardcoded tenant for this round — no terminal-side tenant
    // selection UI exists yet. See VITE_DEFAULT_TENANT_ID in .env.example.
    defaultTenantId: import.meta.env.VITE_DEFAULT_TENANT_ID || '',
  },
  fiscal: {
    // Placeholder tax label applied to every item on fiscal invoices until
    // real per-product tax categories exist in the catalog (assigning real
    // Serbian tax categories is done per-business by the tax admin, out of
    // scope here). See VITE_DEFAULT_TAX_LABEL in .env.example.
    defaultTaxLabel: import.meta.env.VITE_DEFAULT_TAX_LABEL || 'Đ',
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
} as const;

export type Config = typeof config;
