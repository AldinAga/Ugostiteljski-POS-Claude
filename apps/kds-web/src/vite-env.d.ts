/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL: string;
  readonly VITE_API_TIMEOUT: string;
  readonly VITE_WS_URL: string;
  readonly VITE_WS_RECONNECT_INTERVAL: string;
  readonly VITE_WS_MAX_RECONNECT_ATTEMPTS: string;
  readonly VITE_AUTH_TOKEN_KEY: string;
  readonly VITE_KDS_STATION_ID: string;
  readonly VITE_KDS_LOCATION_ID: string;
  readonly VITE_KDS_AUTO_REFRESH_INTERVAL: string;
  readonly VITE_KDS_SOUND_ENABLED: string;
  readonly VITE_ENABLE_PWA: string;
  readonly VITE_ENABLE_DEVTOOLS: string;
  /** '1' in the build the site gateway serves at /kuhinja/. */
  readonly VITE_SERVED_BY_GATEWAY?: string;
  /** The cloud start page (<cloud>/uredjaj) a paired screen hands its address to. */
  readonly VITE_START_PAGE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
