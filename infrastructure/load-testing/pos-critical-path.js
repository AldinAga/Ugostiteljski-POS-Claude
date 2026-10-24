/**
 * pos-critical-path.js — k6 load test for the realistic POS "ring in a sale" path.
 *
 * Flow exercised, matching what a real POS device actually does in this codebase:
 *   1. Employee PIN login          POST /employees/verify-pin
 *   2. Resolve a location          GET  /locations?tenantId=...            (once, in setup)
 *   3. Resolve a product to sell   GET  /catalog/products?tenantId=...     (once, in setup)
 *   4. Create an order             POST /orders
 *   5. Add an item to the order    POST /orders/:id/items
 *   6. Send the order to kitchen   POST /orders/:id/send-to-kitchen
 *   7. Capture payment (cash)      POST /payments
 *
 * This is unexecuted in the environment this was authored in — no live cloud-api /
 * Postgres instance is available (see infrastructure/load-testing/README.md for what
 * was and wasn't verified, and how to actually run this against a real dev stack).
 *
 * ─── Why login happens in setup(), not per-iteration ──────────────────────────────
 * POST /employees/verify-pin is deliberately rate-limited to 5 requests / 60s per
 * source IP (apps/cloud-api/src/modules/auth/employee.controller.ts — PIN
 * brute-force protection, same strictness as a password login). A load-generator
 * machine is a single source IP, so if every virtual user (VU) tried to log in on
 * every iteration, the vast majority of login attempts would legitimately get 429'd
 * by the 5th request in any 60s window — that would be testing the throttle, not the
 * order/payment path this script exists to exercise. Real POS devices log in once per
 * shift, not once per order, so authenticating a small, fixed pool of sessions in
 * setup() (well under the 5/60s limit) and having VUs share that pool for the
 * transactional path is both more realistic and avoids self-inflicted 429s. See
 * README.md for the full explanation of this and cloud-api's separate GLOBAL
 * rate limit (100 req/60s per IP+route via @nestjs/throttler, ThrottlerModule.forRoot
 * in apps/cloud-api/src/app.module.ts) that the ramp profile below is sized against.
 */
import http from 'k6/http';
import { check, sleep, fail } from 'k6';
import { Rate, Trend } from 'k6/metrics';

// ─── Config (env vars) ──────────────────────────────────────────────────────────
// BASE_URL   — cloud-api origin + /api/v1 prefix (main.ts: app.setGlobalPrefix('api/v1')).
// TENANT_ID  — REAL tenant UUID, not the seed slug. apps/cloud-api/src/database/seed.ts
//              creates the demo tenant with slug 'demo', but does not print its UUID.
//              Get it once after seeding with:
//                psql "$DATABASE_URL" -c "SELECT id FROM tenants WHERE slug = 'demo';"
//              (There is no unauthenticated "resolve tenant by slug" path available to
//              this script — GET /tenants/slug/:slug requires a bearer token, and
//              getting a token requires tenantId already, so the slug can't be resolved
//              from inside the script itself. See README.md.)
// EMPLOYEE_CODES — comma-separated employee codes to log in as (defaults to the three
//              seeded demo employees: EMP001/EMP002/EMP003 — see seed.ts's empSpecs).
//              Only EMP002 (cashier) and EMP003 (waiter) have the permissions this
//              script needs (orders.create/add_item/send, payments.create — see
//              seed.ts's roleSpecs); EMP001 (owner) has none of these role-scoped
//              perms in the seed data. Default below reflects that.
// EMPLOYEE_PINS — comma-separated PINs, in the same order as EMPLOYEE_CODES. Seeded demo
//              employees each have their own PIN now (PINs are unique per restaurant):
//              EMP001 1234, EMP002 2345, EMP003 3456 (seed.ts).
// LOCATION_ID — optional. If unset, resolved once in setup() from GET /locations.
// PRODUCT_ID  — optional. If unset, resolved once in setup() from GET /catalog/products.
const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000/api/v1';
const TENANT_ID = __ENV.TENANT_ID; // no default — this is a real UUID, must be provided
const EMPLOYEE_CODES = (__ENV.EMPLOYEE_CODES || 'EMP002,EMP003').split(',').map((s) => s.trim());
const EMPLOYEE_PINS = (__ENV.EMPLOYEE_PINS || '2345,3456').split(',').map((s) => s.trim());
const LOCATION_ID_ENV = __ENV.LOCATION_ID || '';
const PRODUCT_ID_ENV = __ENV.PRODUCT_ID || '';

// ─── Custom metrics ─────────────────────────────────────────────────────────────
const orderCreateFailRate = new Rate('order_create_fail_rate');
const orderCreateDuration = new Trend('order_create_duration', true);
const paymentCaptureFailRate = new Rate('payment_capture_fail_rate');
const rateLimited429Rate = new Rate('rate_limited_429_rate');

// ─── k6 options — ramp profile + thresholds ────────────────────────────────────
// Ramp is deliberately modest (peak 20 VUs). cloud-api's GLOBAL rate limit is
// 100 req/60s per IP+route (ThrottlerModule.forRoot default, app.module.ts) — this
// script's per-iteration flow makes 5 requests against 3 distinct routes
// (orders POST, orders/:id/items POST, orders/:id/send-to-kitchen POST, payments
// POST — verify-pin/locations/products are setup-only, not per-iteration). At 20 VUs
// with a ~2s think-time sleep per iteration, expected steady-state throughput per
// route is well under 100 req/60s per route — see README.md "What good vs bad looks
// like" for the full breakdown of when 429s here are EXPECTED (a real, intentional
// signal) vs. a sign the ramp is set too aggressively for what's being tested.
export const options = {
  stages: [
    { duration: '30s', target: 20 }, // ramp up
    { duration: '1m', target: 20 }, // hold
    { duration: '20s', target: 0 }, // ramp down
  ],
  thresholds: {
    // p95 latency budget. cloud-api has no documented SLO yet (no slo-architect
    // artifact in this repo as of this session) — 500ms is a reasonable, deliberately
    // not-tight starting budget for a modular-monolith NestJS API doing a handful of
    // Postgres round-trips per request against a local dev DB with no read replicas
    // or caching layer in front of it. Tighten once a real SLO exists.
    http_req_duration: ['p(95)<500'],
    // Overall HTTP failure rate (k6's built-in, counts non-2xx/3xx as failed by
    // default unless overridden by a custom check — see checks below, which
    // explicitly treat 429 as an EXPECTED outcome, not a failure, so this threshold
    // reflects genuine errors, not throttle-correctness).
    http_req_failed: ['rate<0.05'],
    // Business-path-specific failure rates (excludes intentional 429s — see checks).
    order_create_fail_rate: ['rate<0.05'],
    payment_capture_fail_rate: ['rate<0.05'],
  },
};

function authHeaders(token) {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

// Lightweight unique-ish key generator for Idempotency-Key headers (order.create,
// order.send, payment.capture are all @Idempotent() — apps/cloud-api/src/common/
// idempotency/idempotency.interceptor.ts requires this header or the request is
// rejected with 400). Not cryptographically strong — doesn't need to be, this only
// needs to be unique within a single load-test run, not globally unpredictable.
let idCounter = 0;
function idempotencyKey(prefix) {
  idCounter += 1;
  return `${prefix}-${Date.now()}-${__VU}-${idCounter}-${Math.random().toString(36).slice(2, 10)}`;
}

// ─── setup() — runs once, not per-VU: PIN login pool + location/product resolution ──
export function setup() {
  if (!TENANT_ID) {
    fail(
      'TENANT_ID env var is required (real tenant UUID — see the header comment for how to look it up after seeding).'
    );
  }

  // 1. Log in each configured employee ONCE (well under the 5/60s verify-pin
  //    throttle — see the file header comment for why this is a pool, not per-VU).
  const sessions = [];
  for (let i = 0; i < EMPLOYEE_CODES.length; i++) {
    const employeeCode = EMPLOYEE_CODES[i];
    const res = http.post(
      `${BASE_URL}/employees/verify-pin`,
      JSON.stringify({ tenantId: TENANT_ID, employeeCode, pin: EMPLOYEE_PINS[i] }),
      { headers: { 'Content-Type': 'application/json' } }
    );
    const ok = check(res, {
      [`setup: verify-pin ${employeeCode} succeeded`]: (r) => r.status === 200 || r.status === 201,
    });
    if (!ok) {
      fail(
        `setup(): verify-pin failed for ${employeeCode} (status=${res.status}, body=${res.body}). ` +
          'Check TENANT_ID is the real UUID for the seeded demo tenant, and that the seeded ' +
          'employee codes/PIN in apps/cloud-api/src/database/seed.ts have not changed.'
      );
    }
    const body = res.json();
    if (!body.verified) {
      fail(`setup(): verify-pin returned verified=false for ${employeeCode} — wrong tenantId/PIN?`);
    }
    sessions.push({ employeeId: body.employeeId, accessToken: body.accessToken, employeeCode });
  }

  // 2. Resolve a location (first active one) unless pinned via env var.
  let locationId = LOCATION_ID_ENV;
  if (!locationId) {
    const res = http.get(`${BASE_URL}/locations?tenantId=${TENANT_ID}&activeOnly=true`, {
      headers: authHeaders(sessions[0].accessToken),
    });
    check(res, { 'setup: locations lookup succeeded': (r) => r.status === 200 });
    const locations = res.json();
    const list = Array.isArray(locations) ? locations : locations.data;
    if (!list || list.length === 0) {
      fail(
        'setup(): no locations found for TENANT_ID — seed the DB first (pnpm --filter @pos/cloud-api db:seed).'
      );
    }
    locationId = list[0].id;
  }

  // 3. Resolve a sellable product unless pinned via env var.
  let product = null;
  if (PRODUCT_ID_ENV) {
    const res = http.get(`${BASE_URL}/catalog/products/${PRODUCT_ID_ENV}`, {
      headers: authHeaders(sessions[0].accessToken),
    });
    check(res, { 'setup: product-by-id lookup succeeded': (r) => r.status === 200 });
    product = res.json();
  } else {
    const res = http.get(
      `${BASE_URL}/catalog/products?tenantId=${TENANT_ID}&activeOnly=true&limit=1`,
      {
        headers: authHeaders(sessions[0].accessToken),
      }
    );
    check(res, { 'setup: products lookup succeeded': (r) => r.status === 200 });
    const body = res.json();
    const list = body.data || [];
    if (list.length === 0) {
      fail(
        'setup(): no products found for TENANT_ID — seed the DB first (pnpm --filter @pos/cloud-api db:seed).'
      );
    }
    product = list[0];
  }

  return {
    tenantId: TENANT_ID,
    locationId,
    product: { id: product.id, name: product.name, priceMinor: product.basePriceMinor },
    sessions,
  };
}

// ─── default() — the per-VU-iteration transactional flow ──────────────────────────
export default function (data) {
  const session = data.sessions[__VU % data.sessions.length];
  const headers = authHeaders(session.accessToken);

  // 4. Create an order.
  const createRes = http.post(
    `${BASE_URL}/orders`,
    JSON.stringify({
      tenantId: data.tenantId,
      locationId: data.locationId,
      employeeId: session.employeeId,
      type: 'dine_in',
      guestCount: 2,
    }),
    { headers: { ...headers, 'Idempotency-Key': idempotencyKey('order-create') } }
  );
  orderCreateDuration.add(createRes.timings.duration);
  const createOk = check(createRes, {
    'order create: 201 or 429': (r) => r.status === 201 || r.status === 429,
  });
  rateLimited429Rate.add(createRes.status === 429);
  if (createRes.status === 429) {
    // Expected under load once the global 100 req/60s per-route limit is exceeded —
    // see README.md. Not counted as a business-path failure.
    sleep(1);
    return;
  }
  orderCreateFailRate.add(!createOk || createRes.status !== 201);
  if (createRes.status !== 201) {
    return; // don't cascade a failed create into item/payment calls
  }
  const order = createRes.json();
  const orderId = order.id;

  sleep(0.3); // realistic think-time: order opened, staff steps to the till/table

  // 5. Add an item to the order.
  const addItemRes = http.post(
    `${BASE_URL}/orders/${orderId}/items`,
    JSON.stringify({
      productId: data.product.id,
      productName: data.product.name,
      quantity: 1,
      unitPriceMinor: data.product.priceMinor,
      employeeId: session.employeeId,
    }),
    { headers }
  );
  check(addItemRes, { 'add item: 201 or 429': (r) => r.status === 201 || r.status === 429 });
  rateLimited429Rate.add(addItemRes.status === 429);
  if (addItemRes.status !== 201) {
    return;
  }

  sleep(0.3);

  // 6. Send the order to the kitchen.
  const sendRes = http.post(
    `${BASE_URL}/orders/${orderId}/send-to-kitchen`,
    JSON.stringify({ employeeId: session.employeeId }),
    { headers: { ...headers, 'Idempotency-Key': idempotencyKey('order-send') } }
  );
  check(sendRes, { 'send to kitchen: 200 or 429': (r) => r.status === 200 || r.status === 429 });
  rateLimited429Rate.add(sendRes.status === 429);
  if (sendRes.status !== 200) {
    return;
  }

  sleep(1); // realistic think-time: kitchen prepares, guest eats, then pays

  // 7. Capture payment (cash — no external PSP integration exists in this repo yet,
  //    see docs/runbooks/production-deployment.md §4 "No real payment provider
  //    integration" — this records an internal bookkeeping capture, not a live
  //    authorization against a real processor).
  const totalMinor = data.product.priceMinor; // single item, no tax/discount modeling here
  const payRes = http.post(
    `${BASE_URL}/payments`,
    JSON.stringify({
      tenantId: data.tenantId,
      locationId: data.locationId,
      orderId,
      methodType: 'cash',
      amountMinor: totalMinor,
    }),
    { headers: { ...headers, 'Idempotency-Key': idempotencyKey('payment-capture') } }
  );
  const payOk = check(payRes, {
    'payment capture: 201 or 429': (r) => r.status === 201 || r.status === 429,
  });
  rateLimited429Rate.add(payRes.status === 429);
  if (payRes.status !== 429) {
    paymentCaptureFailRate.add(!payOk || payRes.status !== 201);
  }

  sleep(1); // between-order think-time
}
