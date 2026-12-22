import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { resolve } from 'path';
// One name for the SW cache and for clearBoardCaches(), which drops it under a licence block.
import { KDS_API_CACHE_NAME } from './src/utils/clearBoardCaches';

export default defineConfig(({ mode }) => {
  // loadEnv (not import.meta.env) -- this file runs in plain Node before
  // Vite's own env injection exists.
  const env = loadEnv(mode, process.cwd(), '');
  // The bundle the site gateway serves at <gateway origin>/kuhinja/. A service worker cannot
  // register on a plain-http LAN origin, and the PWA manifest's scope/start_url ('/') are wrong
  // under /kuhinja/, so that build gets neither (the cloud start page is what gets installed).
  const servedByGateway = env.VITE_SERVED_BY_GATEWAY === '1';
  return {
    base: servedByGateway ? '/kuhinja/' : '/',
    plugins: [
      react(),
      ...(servedByGateway
        ? []
        : [
            VitePWA({
              registerType: 'autoUpdate',
              includeAssets: ['favicon.svg', 'apple-touch-icon.png'],
              manifest: {
                name: 'KDS - Kitchen Display System',
                short_name: 'KDS',
                description: 'Kitchen Display System for restaurant order management',
                theme_color: '#0b0d10',
                background_color: '#0b0d10',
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
                cacheId: 'kds-web-cookie-session-v2',
                cleanupOutdatedCaches: true,
                globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
                runtimeCaching: [
                  {
                    // Auth responses are session-bound and must never enter Cache Storage.
                    urlPattern: ({ url }) =>
                      /^\/api\/backend\/(?:auth\/(?:login|me|logout|ws-ticket|mfa(?:\/.*)?|csrf)|employees\/verify-pin)\/?$/.test(
                        url.pathname
                      ),
                    handler: 'NetworkOnly',
                  },
                  {
                    // Orders never enter Cache Storage: a read the cloud still answers 200 under a
                    // licence block would be stored again after clearBoardCaches() and served as
                    // live on an offline restart (e2e/tests/licence-sw.spec.ts). The labelled
                    // localStorage snapshot (utils/boardCache.ts) is the offline copy.
                    urlPattern: ({ url }) =>
                      /^\/api\/backend\/kds\/(?:board|expo)\/?$/.test(url.pathname),
                    handler: 'NetworkOnly',
                  },
                  {
                    urlPattern: /^https?:\/\/.*\/api\/.*/i,
                    handler: 'NetworkFirst',
                    options: {
                      cacheName: KDS_API_CACHE_NAME,
                      expiration: {
                        maxEntries: 100,
                        maxAgeSeconds: 60 * 60,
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
        '@': resolve(__dirname, './src'),
      },
    },
    server: {
      port: 3003,
      host: true,
      proxy: {
        // Same-origin /api/backend, mirroring pos-web's own vite.config.ts proxy --
        // production's nginx does this rewrite; dev had no equivalent, so every API
        // call 404'd against kds-web's own dev server with nothing to catch it.
        '/api/backend': {
          target: env.CLOUD_API_INTERNAL_URL || 'http://localhost:3000',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api\/backend/, '/api/v1'),
          configure: (proxy) => {
            proxy.on('proxyReq', (proxyReq) => {
              if (env.PROXY_IDENTITY_KDS_WEB) {
                proxyReq.setHeader('x-proxy-identity', env.PROXY_IDENTITY_KDS_WEB);
              }
              proxyReq.setHeader('x-client-cookie-capable', '1');
            });
          },
        },
        '/ws/kds': {
          target: env.CLOUD_API_INTERNAL_URL || 'http://localhost:3000',
          ws: true,
          changeOrigin: true,
        },
      },
    },
    preview: {
      port: 4173,
    },
  };
});
