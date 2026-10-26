/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL: string;
  readonly VITE_API_TIMEOUT: string;
  /** "1" for the bundle the site gateway serves at /kasa/. */
  readonly VITE_SERVED_BY_GATEWAY: string;
  /** Cloud start page, e.g. https://app.example.com/uredjaj (gateway bundle only). */
  readonly VITE_START_PAGE_URL: string;
  readonly VITE_DEFAULT_TENANT_ID: string;
  readonly VITE_GUEST_WEB_URL: string;
  readonly VITE_APP_NAME: string;
  readonly VITE_APP_VERSION: string;
  readonly VITE_ENABLE_OFFLINE_MODE: string;
  readonly VITE_ENABLE_DEBUG_MODE: string;
  readonly VITE_DEFAULT_THEME: string;
  readonly VITE_BRAND_NAME: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
