// ─── Content-Security-Policy ────────────────────────────────────────────────
// Kept deliberately identical in shape to apps/admin-web/next.config.js so the
// two admin surfaces do not drift; see that file for the full rationale.
//
// Defense-in-depth for the cross-tenant administrative surface. Authentication
// now uses an httpOnly same-origin cookie, but CSP still reduces the impact of
// script and framing injection.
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

// API traffic is same-origin through /api/backend. Operators may add explicit
// destinations for separately configured telemetry with CSP_CONNECT_SRC.
function connectSrc() {
  if (process.env.CSP_CONNECT_SRC) return process.env.CSP_CONNECT_SRC;
  return "'self'";
}

const contentSecurityPolicy = [
  "default-src 'self'",
  // 'unsafe-eval' is dev-only (webpack HMR + React refresh); headers() applies
  // to `next dev` too.
  // https://challenges.cloudflare.com is added here for the Cloudflare Turnstile
  // bot-check widget on the login form (its script tag loads from there).
  `script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com${isDev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http:",
  "font-src 'self' data:",
  `connect-src 'self' ${connectSrc()}${isDev ? ' ws: wss:' : ''}`,
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  // Was 'none'. Central-admin can configure a YouTube video as the login-screen background
  // (Postavke > Login pozadina, LoginBackground.tsx) -- youtube-nocookie.com is the ONLY
  // origin allowed to be framed, not a broad relaxation of this policy.
  // https://challenges.cloudflare.com added alongside youtube-nocookie.com: the
  // Turnstile bot-check widget on the login form renders its (visible or
  // invisible) challenge in an iframe from that origin.
  "frame-src https://www.youtube-nocookie.com https://challenges.cloudflare.com",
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
  async rewrites() {
    const cloudApi = (process.env.CLOUD_API_INTERNAL_URL || 'http://localhost:3000').replace(
      /\/+$/,
      ''
    );
    return [
      {
        source: '/api/backend/:path*',
        destination: `${cloudApi}/api/v1/central/:path*`,
      },
      // Separate from /api/backend on purpose: that one always prepends /central and every
      // route behind it expects an authenticated central-admin session. This app's own login
      // screen needs to read the platform login-background config BEFORE any session exists
      // (PlatformController's GET route is genuinely public, unprefixed) -- routed here
      // instead of adding an exception to the authenticated proxy above.
      {
        source: '/api/public/:path*',
        destination: `${cloudApi}/api/v1/:path*`,
      },
    ];
  },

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
