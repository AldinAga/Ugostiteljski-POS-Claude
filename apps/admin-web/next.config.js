// ─── Content-Security-Policy ────────────────────────────────────────────────
// Defense-in-depth for the administrative surface. Authentication now uses an
// httpOnly same-origin cookie, but CSP still reduces the impact of script and
// framing injection.
//
// WHAT WAS VERIFIED, NOT ASSUMED — `next build` output was inspected at
// .next/server/app/*.html. Every prerendered page contains FIVE inline
// <script> tags with no nonce and no integrity attribute:
//
//   <script>(self.__next_f=self.__next_f||[]).push([0]); ...
//   <script>self.__next_f.push([1,"1:HL[\"/_next/static/css/....css\",\"style\"]\n"])
//   ... plus the RSC flight payload for the route.
//
// That is how the App Router streams the React Server Component payload to the
// client; without it the page does not hydrate at all. So `script-src 'self'`
// alone would produce a blank admin panel, and 'unsafe-inline' is REQUIRED
// here in a way it is not for the Vite PWAs (whose dist/index.html contains
// zero inline script — see infrastructure/docker/nginx-spa.conf).
//
// The correct fix is a per-request nonce generated in middleware.ts and passed
// via the `x-nonce` header, which Next 14 propagates onto those bootstrap
// scripts. The auth proxy middleware does not yet generate that nonce; until a
// nonce is added, script-src here is documented-weak by necessity and
// the remaining directives (object-src, base-uri, form-action, frame-ancestors)
// carry the load against script injection, clickjacking and base-tag hijacking.
//
// style-src also carries 'unsafe-inline'. No inline <style> appears in the
// production HTML (Tailwind emits an external stylesheet), but the dev overlay
// and Next's client-side style insertion do use it, and pinning it down buys
// nothing while script-src is already 'unsafe-inline'.
const isDev = process.env.NODE_ENV !== 'production';

// API traffic is same-origin through /api/backend. Operators may add explicit
// destinations for separately configured telemetry with CSP_CONNECT_SRC.
function connectSrc() {
  if (process.env.CSP_CONNECT_SRC) return process.env.CSP_CONNECT_SRC;
  return "'self'";
}

const contentSecurityPolicy = [
  "default-src 'self'",
  // 'unsafe-eval' is dev-only: the webpack HMR runtime and React refresh both
  // need it, and headers() applies to `next dev` as well as production.
  // https://challenges.cloudflare.com is added here for the Cloudflare Turnstile
  // bot-check widget on the login form (its script tag loads from there).
  `script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com${isDev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  // Admin screens render operator-supplied catalog/product image URLs.
  "img-src 'self' data: blob: https: http:",
  "font-src 'self' data:",
  `connect-src 'self' ${connectSrc()}${isDev ? ' ws: wss:' : ''}`,
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  // Was 'none'. The login-screen background can be configured (from central-admin-web) as a
  // YouTube video -- youtube-nocookie.com is the ONLY origin allowed to be framed, not a
  // broad relaxation of this policy. See components/LoginBackground.tsx.
  // https://challenges.cloudflare.com added alongside youtube-nocookie.com: the
  // Turnstile bot-check widget on the login form renders its (visible or
  // invisible) challenge in an iframe from that origin.
  "frame-src https://www.youtube-nocookie.com https://challenges.cloudflare.com",
  "frame-ancestors 'none'",
]
  .join('; ')
  // Collapse any accidental double spaces so the header stays readable.
  .replace(/\s{2,}/g, ' ');

// NOTE ON HSTS — deliberately not emitted here.
// This app serves plain HTTP inside its container; TLS is terminated upstream
// (see infrastructure/docker/Dockerfile.admin-web, which EXPOSEs a plain HTTP
// port). RFC 6797 §7.2 requires browsers to ignore Strict-Transport-Security
// received over a non-secure transport, so emitting it from here would be inert
// in the normal case — and actively harmful in the abnormal one, because an
// HSTS pin picked up against a LAN hostname or bare IP persists in the browser
// profile for max-age and can lock operators out of sibling plain-HTTP services
// with no clickthrough. HSTS belongs on whatever terminates TLS.

const securityHeaders = [
  { key: 'Content-Security-Policy', value: contentSecurityPolicy },
  // Superseded by frame-ancestors in CSP3-aware browsers; kept for older ones.
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  {
    key: 'Permissions-Policy',
    value: 'geolocation=(), camera=(), microphone=(), payment=(), usb=(), serial=(), bluetooth=()',
  },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  async rewrites() {
    const cloudApi = (process.env.CLOUD_API_INTERNAL_URL || 'http://localhost:3000').replace(
      /\/+$/,
      ''
    );
    return [
      {
        source: '/api/backend/:path*',
        destination: `${cloudApi}/api/v1/:path*`,
      },
    ];
  },

  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },

  reactStrictMode: true,
  // Minimal production Docker image (see infrastructure/docker/Dockerfile.admin-web):
  // traces only the deps actually used and emits .next/standalone/server.js.
  // https://nextjs.org/docs/pages/api-reference/next-config-js/output
  output: 'standalone',
  // transpile workspace packages
  transpilePackages: ['@pos/contracts', '@pos/api-client', '@pos/ui-web', '@pos/logging'],
  eslint: {
    // `next build` runs its own bundled ESLint pass and, under this pnpm
    // workspace's strict node_modules isolation, fails to resolve
    // @typescript-eslint/eslint-plugin even though it's a real devDependency
    // here (adding it explicitly did not fix this — a pnpm/Next ESLint
    // resolution quirk, not a missing package). Linting is already a
    // separate, required CI job (.github/workflows/ci.yml) that runs
    // `pnpm lint` directly, so skip the redundant/broken in-build lint
    // rather than let it block every production build.
    ignoreDuringBuilds: true,
  },

  // env vars exposed to the browser (NEXT_PUBLIC_*)
  publicRuntimeConfig: {},
};

module.exports = nextConfig;
