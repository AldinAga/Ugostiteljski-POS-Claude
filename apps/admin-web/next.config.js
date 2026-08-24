// ─── Content-Security-Policy ────────────────────────────────────────────────
// WHY THIS EXISTS: the admin JWT is kept in localStorage (see stores/), so a
// single XSS here is a full session takeover. The CSP is the mitigation that
// actually applies to that, not a checklist item.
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
// scripts. That requires adding app middleware, which is outside this change's
// scope; until it lands, script-src here is documented-weak by necessity and
// the remaining directives (object-src, base-uri, form-action, frame-ancestors)
// carry the load against script injection, clickjacking and base-tag hijacking.
//
// style-src also carries 'unsafe-inline'. No inline <style> appears in the
// production HTML (Tailwind emits an external stylesheet), but the dev overlay
// and Next's client-side style insertion do use it, and pinning it down buys
// nothing while script-src is already 'unsafe-inline'.
const isDev = process.env.NODE_ENV !== 'production';

// connect-src is derived from the real config rather than guessed.
// NEXT_PUBLIC_API_URL is inlined into the client bundle at BUILD time (see
// infrastructure/docker/Dockerfile.admin-web, which passes it as a --build-arg
// for exactly that reason). Next evaluates headers() at build time too, so
// reading it here resolves to the same value the browser code will call.
// CSP_CONNECT_SRC is an explicit operator override for setups that talk to
// more than one origin.
function apiOrigin() {
  const raw = process.env.NEXT_PUBLIC_API_URL;
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    // Malformed value: fail open on connect-src rather than break every API
    // call in the admin panel over a typo in an env var.
    return null;
  }
}

function connectSrc() {
  if (process.env.CSP_CONNECT_SRC) return process.env.CSP_CONNECT_SRC;
  const origin = apiOrigin();
  if (origin) return origin;
  // No API origin configured at build time (e.g. a bare `next build` in CI).
  // Restrict by scheme only rather than emit a policy that blocks everything.
  return 'http: https:';
}

const contentSecurityPolicy = [
  "default-src 'self'",
  // 'unsafe-eval' is dev-only: the webpack HMR runtime and React refresh both
  // need it, and headers() applies to `next dev` as well as production.
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  // Admin screens render operator-supplied catalog/product image URLs.
  "img-src 'self' data: blob: https: http:",
  "font-src 'self' data:",
  `connect-src 'self' ${connectSrc()}${isDev ? ' ws: wss:' : ''}`,
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-src 'none'",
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

  // custom webpack config if needed
  webpack: (config) => {
    return config;
  },
};

module.exports = nextConfig;
