/**
 * Single source of truth for the addresses and tenant the browser suite talks to.
 *
 * Both `playwright.config.ts` (which injects them into the Vite dev server as
 * `VITE_*` env vars) and the `backend` fixture (which intercepts calls to them)
 * import from here, so there is exactly one place to repoint the suite.
 *
 * Pointing the suite at a REAL backend is therefore a config change, not a rewrite:
 *
 *   E2E_REAL_BACKEND=1 \
 *   E2E_API_BASE_URL=http://localhost:3000/api/v1 \
 *   E2E_GATEWAY_BASE_URL=http://localhost:3100 \
 *   E2E_TENANT_ID=<seeded tenant uuid> \
 *   npx playwright test
 *
 * With `E2E_REAL_BACKEND=1` the fixture installs no `page.route()` handlers at all
 * and every request goes to the real services (see fixtures/backend.ts).
 */

/** Deliberately NOT localhost:3000 — that port is the pos-web dev server itself. */
export const CLOUD_API_BASE_URL = process.env.E2E_API_BASE_URL ?? 'http://127.0.0.1:4010/api/v1';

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

/** Origins the `backend` fixture is allowed to intercept. Nothing else is touched. */
export const INTERCEPTED_ORIGINS = [
  new URL(CLOUD_API_BASE_URL).origin,
  new URL(GATEWAY_BASE_URL).origin,
] as const;

/** Path prefix cloud-api is mounted under (`app.setGlobalPrefix('api/v1')` in main.ts). */
export const CLOUD_API_PREFIX = new URL(CLOUD_API_BASE_URL).pathname.replace(/\/$/, '');
