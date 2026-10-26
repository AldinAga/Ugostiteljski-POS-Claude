/**
 * Single source of truth for the addresses and tenant the browser suite talks to.
 *
 * Both `playwright.config.ts` (which injects them into the Vite dev server as
 * `VITE_*` env vars) and the `backend` fixture (which intercepts calls to them)
 * import from here, so there is exactly one place to repoint the suite.
 *
 * pos-web reaches the two backends in two different ways, and the fixture mirrors both:
 *
 *   - cloud-api: ALWAYS through the SAME-ORIGIN path `/api/backend` (src/utils/config.ts has
 *     it hard-coded; there is no env override). In production nginx rewrites it to cloud-api's
 *     `/api/v1`, in `vite dev` the proxy in vite.config.ts does. Auth is a cookie session plus a
 *     CSRF token, not a bearer header, so the page origin itself is the "API origin".
 *   - site-gateway: a cross-origin URL from `VITE_GATEWAY_BASE_URL`.
 *
 * Pointing the suite at a REAL backend is therefore a config change, not a rewrite:
 *
 *   E2E_REAL_BACKEND=1 \
 *   CLOUD_API_INTERNAL_URL=http://localhost:3000 \   (read by vite.config.ts's proxy)
 *   E2E_GATEWAY_BASE_URL=http://localhost:3100 \
 *   E2E_TENANT_ID=<seeded tenant uuid> \
 *   npx playwright test
 *
 * With `E2E_REAL_BACKEND=1` the fixture installs no `page.route()` handlers at all
 * and every request goes to the real services (see fixtures/backend.ts).
 */

/** Deliberately NOT localhost:3100 — a dedicated port keeps un-mocked calls obvious. */
export const GATEWAY_BASE_URL = process.env.E2E_GATEWAY_BASE_URL ?? 'http://127.0.0.1:4020';

/**
 * pos-web has no tenant-selection UI (see src/utils/config.ts) — the tenant is baked
 * into the terminal via VITE_DEFAULT_TENANT_ID. Login and catalog loading both hard-fail
 * with "Terminal nije podešen…" if this is empty, so the suite must always supply one.
 */
export const E2E_TENANT_ID = process.env.E2E_TENANT_ID ?? '11111111-1111-4111-8111-111111111111';

/** When true, no request interception happens — the suite runs full-stack. */
export const USE_REAL_BACKEND = process.env.E2E_REAL_BACKEND === '1';

/** Same-origin prefix cloud-api is mounted under for the browser (src/utils/config.ts). */
export const CLOUD_API_PROXY_PREFIX = '/api/backend';

/** The gateway origin the fixture is allowed to intercept (cross-origin). */
export const GATEWAY_ORIGIN = new URL(GATEWAY_BASE_URL).origin;

/**
 * kds-web's own dev server, built the way the gateway serves it (under /kuhinja/). The
 * shared-origin spec serves it on the till's gateway-build origin, as the real gateway does.
 */
export const KDS_GATEWAY_BUILD_PORT = Number(
  process.env.E2E_KDS_PORT ?? Number(process.env.E2E_PORT ?? 3000) + 2
);
