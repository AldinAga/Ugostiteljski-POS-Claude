import { servedByGateway } from './gatewayMode';

export const config = {
  api: {
    // nginx maps this same-origin path to cloud-api's internal /api/v1 prefix.
    baseUrl: '/api/backend',
    timeout: Number(import.meta.env.VITE_API_TIMEOUT) || 30000,
  },
  gateway: {
    // Site Gateway runs locally at the restaurant (see apps/site-gateway/src/config,
    // PORT default 3100) — printing and fiscalization go through it, not cloud-api.
    // Served by the gateway itself (/kasa/), its routes are on the page's own origin.
    baseUrl: servedByGateway()
      ? ''
      : import.meta.env.VITE_GATEWAY_BASE_URL || 'http://localhost:3100',
    timeout: Number(import.meta.env.VITE_GATEWAY_TIMEOUT) || 15000,
  },
  ws: {
    // Same-origin nginx upgrade path for KdsGateway order-ready notifications.
    url: '/ws/kds',
  },
  tenant: {
    // Fallback ONLY for an unpaired dev build. A paired terminal uses the tenant of its gateway
    // device (utils/tenant.ts getActiveTenantId); never read this directly. See .env.example.
    defaultTenantId: import.meta.env.VITE_DEFAULT_TENANT_ID || '',
  },
  startPage: {
    // The cloud's device start page (<cloud>/uredjaj). After pairing, the till hands it the
    // gateway's address so a later visit finds the gateway again. Build-time because the gateway
    // bundle is served from a LAN address and cannot infer the cloud's origin from its own.
    url: import.meta.env.VITE_START_PAGE_URL || '',
  },
  guest: {
    // Where a table's printed QR code points a guest's phone (apps/guest-web,
    // see /t/:token in its App.tsx). Not proxied through nginx like the API --
    // it's a separate origin the guest's own device loads directly.
    baseUrl: import.meta.env.VITE_GUEST_WEB_URL || 'http://localhost:3005',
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
    // Split a bill by items (kasa B3). Off until the gateway endpoint is merged; see
    // docs/superpowers/specs/2026-12-20-pos-split-by-items-ux.md.
    splitByItems: import.meta.env.VITE_ENABLE_SPLIT_BY_ITEMS === 'true',
  },
  theme: {
    default: import.meta.env.VITE_DEFAULT_THEME || 'dark',
    brand: import.meta.env.VITE_BRAND_NAME || 'default',
  },
} as const;

export type Config = typeof config;
