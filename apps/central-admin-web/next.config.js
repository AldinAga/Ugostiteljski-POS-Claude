// ─── Content-Security-Policy ────────────────────────────────────────────────
// Kept deliberately identical in shape to apps/admin-web/next.config.js so the
// two admin surfaces do not drift; see that file for the full rationale.
//
// WHY THIS EXISTS: the central-admin JWT lives in localStorage, and this app
// has the widest blast radius in the project (cross-tenant administration), so
// an XSS here is the worst single-page compromise available.
//
// WHAT WAS VERIFIED, NOT ASSUMED — `next build` output was inspected at
// .next/server/app/*.html for the sibling admin-web app on the same Next
// 14.2 App Router version. Every prerendered page emits five nonce-less inline
// <script> tags carrying the RSC flight payload
// (`self.__next_f.push([1,"..."])`). Hydration depends on them, so
// `script-src 'self'` would render a blank page. 'unsafe-inline' is therefore
// required until a middleware-generated per-request nonce is introduced —
// unlike the Vite PWAs, whose dist/index.html has zero inline script and gets a
// strict `script-src 'self'` (infrastructure/docker/nginx-spa.conf).
const isDev = process.env.NODE_ENV !== 'production';

// connect-src derived from the real config: NEXT_PUBLIC_API_URL is inlined into
// the client bundle at build time (Dockerfile.central-admin-web passes it as a
// --build-arg), and Next evaluates headers() at build time as well, so this
// resolves to the same origin the browser code will actually call.
function apiOrigin() {
  const raw = process.env.NEXT_PUBLIC_API_URL;
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

function connectSrc() {
  if (process.env.CSP_CONNECT_SRC) return process.env.CSP_CONNECT_SRC;
  const origin = apiOrigin();
  if (origin) return origin;
  return 'http: https:';
}

const contentSecurityPolicy = [
  "default-src 'self'",
  // 'unsafe-eval' is dev-only (webpack HMR + React refresh); headers() applies
  // to `next dev` too.
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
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
  .replace(/\s{2,}/g, ' ');

// NOTE ON HSTS — deliberately not emitted here. This app serves plain HTTP
// inside its container and TLS is terminated upstream, so per RFC 6797 §7.2 the
// header would be ignored by browsers anyway; and where it is not ignored, an
// HSTS pin acquired against a LAN hostname or bare IP persists for max-age and
// can lock operators out of sibling plain-HTTP services. HSTS belongs on the
// component that owns the TLS socket.

const securityHeaders = [
  { key: 'Content-Security-Policy', value: contentSecurityPolicy },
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
  // Minimal production Docker image (see infrastructure/docker/Dockerfile.central-admin-web):
  // traces only the deps actually used and emits .next/standalone/server.js.
  // https://nextjs.org/docs/pages/api-reference/next-config-js/output
  output: 'standalone',
  transpilePackages: [
    '@pos/contracts',
    '@pos/entitlement-contracts',
    '@pos/api-client',
    '@pos/ui-web',
    '@pos/logging',
  ],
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
};

module.exports = nextConfig;
