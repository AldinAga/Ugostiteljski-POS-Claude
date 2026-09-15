import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    plugins: [react()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
    server: {
      // Next free port after pos-web's 3004.
      port: 3005,
      host: true,
      proxy: {
        // Same-origin in dev, same as pos-web's own proxy -- guest-web authenticates with a
        // plain Bearer token (no cookie session, no proxy-identity headers: there is no
        // employee session here to make cookie-capable), so this exists purely to avoid a
        // cross-origin fetch in dev, not to satisfy ProxyIdentityService.
        '/api/backend': {
          target: env.CLOUD_API_INTERNAL_URL || 'http://localhost:3000',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api\/backend/, '/api/v1'),
        },
      },
    },
    build: {
      target: 'esnext',
      sourcemap: true,
    },
  };
});
