import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import path from 'path';

export default defineConfig(({ mode }) => {
  // loadEnv (not import.meta.env) because this file itself runs in plain
  // Node, before Vite's own env injection exists -- this is also how a
  // non-VITE_-prefixed var like PROXY_IDENTITY_POS_WEB stays out of the
  // client bundle while still being readable here.
  const env = loadEnv(mode, process.cwd(), '');
  // The bundle the site gateway serves at <gateway origin>/kasa/. A service worker cannot register
  // on a plain-http LAN origin, and the PWA manifest's scope/start_url ('/') are wrong under
  // /kasa/, so that build gets neither (the cloud start page is what the user installs).
  const servedByGateway = env.VITE_SERVED_BY_GATEWAY === '1';
  return {
    base: servedByGateway ? '/kasa/' : '/',
    plugins: [
      react(),
      ...(servedByGateway
        ? []
        : [
            VitePWA({
              registerType: 'autoUpdate',
              includeAssets: ['favicon.ico', 'apple-touch-icon.png', 'mask-icon.svg'],
              manifest: {
                name: 'Ugostiteljski POS',
                short_name: 'POS',
                description: 'Touchscreen POS aplikacija za ugostiteljske objekte',
                theme_color: '#1a1a2e',
                background_color: '#0f0f1a',
                display: 'standalone',
                orientation: 'landscape',
                scope: '/',
                start_url: '/',
                icons: [
                  {
                    src: 'pwa-192x192.png',
                    sizes: '192x192',
                    type: 'image/png',
                  },
                  {
                    src: 'pwa-512x512.png',
                    sizes: '512x512',
                    type: 'image/png',
                  },
                  {
                    src: 'pwa-512x512.png',
                    sizes: '512x512',
                    type: 'image/png',
                    purpose: 'any maskable',
                  },
                ],
              },
              workbox: {
                globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
                runtimeCaching: [
                  {
                    urlPattern: /^https:\/\/api\./i,
                    handler: 'NetworkFirst',
                    options: {
                      cacheName: 'api-cache',
                      networkTimeoutSeconds: 10,
                      expiration: {
                        maxEntries: 100,
                        maxAgeSeconds: 60 * 60 * 24,
                      },
                    },
                  },
                ],
              },
            }),
          ]),
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
    server: {
      // 3000 is cloud-api's own port (see apps/cloud-api/.env's PORT=3000) --
      // pos-web needs a real, reachable backend to proxy to, so it cannot
      // also claim that port. 3004 is the next free one after
      // admin-web/kds-web's 3001/3003.
      port: 3004,
      host: true,
      proxy: {
        // Cloud API is always reached through same-origin /api/backend (see
        // .env.example) -- production's nginx does this rewrite; dev had no
        // equivalent, so every API call 404'd against pos-web's own dev
        // server with nothing to catch it. Mirrors admin-web's
        // next.config.js rewrite (/api/backend/:path* -> cloud-api's /api/v1/:path*).
        '/api/backend': {
          target: env.CLOUD_API_INTERNAL_URL || 'http://localhost:3000',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api\/backend/, '/api/v1'),
          // Identifies this proxy to cloud-api's ProxyIdentityService so it
          // treats the request as cookie-capable (same mechanism
          // admin-web's own middleware.ts provides via a
          // real reverse proxy in production). Without this,
          // POST /employees/verify-pin still authenticates correctly but
          // silently omits csrfToken from its response (falls back to the
          // bearer-token/no-cookie shape meant for un-proxied device
          // clients) -- which auth.ts's loginWithPin then treats as a
          // failed login, since it requires csrfToken to be present.
          configure: (proxy) => {
            proxy.on('proxyReq', (proxyReq) => {
              if (env.PROXY_IDENTITY_POS_WEB) {
                proxyReq.setHeader('x-proxy-identity', env.PROXY_IDENTITY_POS_WEB);
              }
              proxyReq.setHeader('x-client-cookie-capable', '1');
            });
          },
        },
        // KDS order-ready notifications (see .env.example) -- same-origin
        // /ws/kds, proxied to cloud-api's WebSocket gateway.
        '/ws/kds': {
          target: env.CLOUD_API_INTERNAL_URL || 'http://localhost:3000',
          ws: true,
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/ws\/kds/, '/ws/kds'),
        },
      },
    },
    build: {
      target: 'esnext',
      sourcemap: true,
    },
  };
});
