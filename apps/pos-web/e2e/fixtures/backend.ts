/**
 * ============================================================================
 * WHAT IS FAKED HERE, AND WHY — read this before trusting any test in ./e2e
 * ============================================================================
 *
 * This fixture intercepts, via Playwright `page.route()`, every HTTP call pos-web
 * makes to:
 *
 *   1. cloud-api      (apps/cloud-api)      — our own service
 *   2. site-gateway   (apps/site-gateway)   — our own service
 *
 * That is a DELIBERATE VIOLATION of the usual rule "mock external services only,
 * never mock your own app". It is not a stylistic choice and it is not hidden:
 *
 *   THIS ENVIRONMENT HAS NO POSTGRES, NO RUNNING cloud-api, AND NO DOCKER DAEMON.
 *   The pos-web Vite dev server is the only thing that can actually be started.
 *
 * Without interception there would be zero browser coverage of the POS at all.
 * With it, we get real Chromium, the real bundle, the real React render tree, the
 * real router, the real zustand stores, the real axios clients, and the real
 * Serbian UI strings — everything except the server processes.
 *
 * ---------------------------------------------------------------------------
 * WHAT THESE TESTS THEREFORE DO PROVE
 * ---------------------------------------------------------------------------
 *   - The app boots and renders in a real browser (nothing had ever checked this).
 *   - Routing + AuthGuard + session persistence in real localStorage.
 *   - The real Serbian copy on screen, at the real DOM/ARIA level.
 *   - Client-side state machines: cart totals, item statuses, button enable/disable.
 *   - The exact request SHAPES pos-web emits (asserted against the real controllers).
 *   - Client-side fail-closed / de-duplication logic, which lives in pos-web.
 *
 * ---------------------------------------------------------------------------
 * WHAT THEY CANNOT PROVE
 * ---------------------------------------------------------------------------
 *   - That cloud-api or site-gateway actually accept these requests.
 *   - Auth/permission guards, tenancy isolation, DB constraints, migrations.
 *   - Server-side idempotency, the outbox worker, or real fiscalization.
 *   - Any contract DRIFT: if a real controller changes, these mocks keep passing.
 *     The response shapes below are hand-verified against the real code (each one
 *     carries a `Contract:` comment naming its source file) — they must be
 *     re-verified whenever those controllers change.
 *
 * ---------------------------------------------------------------------------
 * RUNNING AGAINST A REAL BACKEND
 * ---------------------------------------------------------------------------
 * cloud-api is reached by the app ONLY through the same-origin `/api/backend` path with a cookie
 * session (X-Client-Cookie-Capable on every call, X-CSRF-Token on mutations). This fixture
 * therefore intercepts `/api/backend/*` on the page's own origin and models the session: it
 * answers 401 until POST /employees/verify-pin sets one, serves GET /auth/me, and rejects
 * cookie-session mutations that lack the CSRF token it issued.
 *
 * Set `E2E_REAL_BACKEND=1` (plus CLOUD_API_INTERNAL_URL for the Vite proxy / E2E_GATEWAY_BASE_URL /
 * E2E_TENANT_ID — see fixtures/endpoints.ts). The fixture then installs NO routes
 * and every request goes to the real services. Scenario-driven tests that inject
 * failures are tagged `@mocked` and can be excluded with `--grep-invert @mocked`.
 */
import { test as base, expect } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { CLOUD_API_PROXY_PREFIX, GATEWAY_ORIGIN, USE_REAL_BACKEND } from './endpoints';
import {
  AREA_HALL,
  TABLE_ONE,
  CATEGORIES,
  DEVICE_CREDENTIAL,
  DEVICE_ID,
  EMPLOYEE_FIRST_NAME,
  EMPLOYEE_ID,
  EMPLOYEE_LAST_NAME,
  LOCATION_ID,
  PRINTER_ID,
  PRODUCTS,
  TENANT_ID,
} from './seed';

// ---------------------------------------------------------------------------
// Scenario knobs
// ---------------------------------------------------------------------------

/** Mirrors FiscalComplianceMode in src/services/fiscal.ts. */
export type FiscalComplianceMode = 'required' | 'optional' | 'disabled';

/** Mirrors FiscalDocumentStatus in src/services/fiscal.ts, plus a call-level failure. */
export type FiscalIssuance =
  'succeeded' | 'failed_retryable' | 'failed_terminal' | 'gateway-unreachable';

export interface BackendScenario {
  /** POST /employees/verify-pin outcome. */
  pin: 'accepted' | 'rejected';
  /**
   * When true, every authenticated gateway route answers the uniform 401 the default-deny hook
   * produces — the revoked-credential / re-provisioned-gateway case.
   */
  gatewayRejectsDevice: boolean;
  /** GET /fiscal/profiles -> active profile's fiscal_compliance_mode. */
  fiscalComplianceMode: FiscalComplianceMode;
  /** POST /fiscal/invoices outcome. */
  fiscalIssuance: FiscalIssuance;
  /** POST /fiscal/invoices/:id/(refund|copy) outcome (till flows, spec 2026-12-08 section 3). */
  tillFlow: FiscalIssuance;
  /**
   * GET /fiscal/profiles -> stornoApprovalThresholdMinor (null = the field is absent, i.e. a gateway
   * older than the feature). A storno above it needs a supervisor approval header.
   */
  stornoApprovalThresholdMinor: number | null;
  /** POST /auth/approval-assertion (cloud) outcome: a supervisor's PIN check for one storno. */
  approval: 'accepted' | 'rejected' | 'cloud-unreachable';
  /** How the fiscalized bill was paid: the gateway's payments column (null = a row from before v25). */
  tender: 'cash' | 'card' | 'mixed' | 'unknown';
  /** GET /printers — 'none' makes printReceipt() throw, exercising the print-unavailable line. */
  printer: 'available' | 'none';
  /**
   * Artificial latency on POST /orders only. Used to hold the first order-creation
   * request open long enough for a second concurrent caller to race it.
   */
  createOrderDelayMs: number;
  /**
   * GET /payments/cash-sessions (cloud-api). 'open' -> one open shift; 'none' -> an empty
   * page; 'forbidden' -> 403, the answer a waiter without payments.view gets (ruling R1).
   */
  cashSession: 'open' | 'none' | 'forbidden';
  /** GET /auth/me -> effective permissions of the logged-in employee (gates e.g. payment voids). */
  permissions: string[];
}

const DEFAULT_SCENARIO: BackendScenario = {
  pin: 'accepted',
  gatewayRejectsDevice: false,
  fiscalComplianceMode: 'optional',
  fiscalIssuance: 'succeeded',
  tillFlow: 'succeeded',
  stornoApprovalThresholdMinor: null,
  approval: 'accepted',
  tender: 'cash',
  printer: 'available',
  createOrderDelayMs: 0,
  cashSession: 'open',
  permissions: [
    'orders.create',
    'orders.read',
    'orders.add_item',
    'orders.cancel_sent_item',
    'payments.view',
    'payments.void',
  ],
};

/** The open shift the mocked cloud-api reports; cash payments must carry it (ruling R1). */
export const CASH_SESSION_ID = '99999999-9999-4999-8999-999999999999';

export interface RecordedRequest {
  method: string;
  /** Pathname only, with the cloud-api `/api/v1` prefix stripped. */
  path: string;
  url: string;
  body: unknown;
  /** Lower-cased request headers, so device-auth headers can be asserted on the wire. */
  headers: Record<string, string>;
}

/**
 * Narrows a recorded request's parsed JSON body to an object so contract assertions can
 * index into it. Throws (rather than casting silently) when the body was not JSON — a test
 * asserting on a body that never arrived should fail loudly, not read `undefined`.
 */
export function jsonBody(request: RecordedRequest | undefined): Record<string, unknown> {
  if (!request || typeof request.body !== 'object' || request.body === null) {
    throw new Error(
      `No JSON object body recorded for ${request?.method ?? '<missing request>'} ${request?.path ?? ''}`
    );
  }
  return request.body as Record<string, unknown>;
}

export interface Backend {
  /** Mutate BEFORE the action under test; handlers read it at request time. */
  scenario: BackendScenario;
  /** Every intercepted request, in arrival order. */
  readonly requests: RecordedRequest[];
  /** How many times `method path` was received. `path` is matched exactly. */
  countOf(method: string, path: string): number;
  /** All recorded requests matching `method` + `path`. */
  matching(method: string, path: string): RecordedRequest[];
  /** True when interception is off (E2E_REAL_BACKEND=1). */
  readonly isMocked: boolean;
  /**
   * Wipes the seeded gateway device credential, so the next `page.goto()` boots a terminal that
   * has never been paired. Must be called BEFORE navigating.
   *
   * The default is paired: every test in this suite other than the pairing specs is about a
   * till that was installed and paired long ago, and would otherwise be bounced to /pairing
   * before it rendered anything.
   */
  unpairTerminal(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

/**
 * Cross-origin XHR from the page to the API/gateway origins is still subject to the
 * browser's CORS check even when Playwright fulfills the request, so every fulfilled
 * response carries permissive CORS headers and preflights are answered.
 */
const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
  'access-control-allow-headers':
    'content-type,authorization,x-tenant-id,idempotency-key,x-idempotency-key,x-device-id,x-device-credential',
  // Without this the browser hides Retry-After from the page's JS on a cross-origin 429, and
  // the pairing screen's wait countdown would silently fall back to its default.
  'access-control-expose-headers': 'retry-after',
  'access-control-max-age': '600',
};

async function json(route: Route, status: number, body: unknown): Promise<void> {
  await route.fulfill({
    status,
    contentType: 'application/json',
    headers: CORS_HEADERS,
    body: JSON.stringify(body),
  });
}

function parseBody(route: Route): unknown {
  const raw = route.request().postData();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

// ---------------------------------------------------------------------------
// In-memory order model — mirrors site-gateway's LocalOrderService closely enough
// for pos-web's cart store, including its synthesized revision/status rules.
// Contract: apps/site-gateway/src/components/orders/order-routes.ts::toOrderResponse
// ---------------------------------------------------------------------------

interface ServerItem {
  id: string;
  productId: string | null;
  productName: string;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
  status: 'pending' | 'sent' | 'voided';
}

interface ServerPayment {
  id: string;
  methodType: 'cash' | 'card';
  status: 'captured' | 'voided';
  amountMinor: number;
  reference: string | null;
  employeeId: string;
  cashSessionId: string | null;
  /** Split by items: what part of which line this payment covers (absent = a whole-bill payment). */
  allocations?: Array<{ orderItemId?: string; amountMinor: number }>;
}

interface ServerOrder {
  id: string;
  currency: string;
  localSequence: number;
  items: ServerItem[];
  payments: ServerPayment[];
}

// Contract: order-routes.ts::toPaymentResponse.
function paymentResponse(order: ServerOrder, p: ServerPayment) {
  return {
    id: p.id,
    orderId: order.id,
    methodType: p.methodType,
    status: p.status,
    amountMinor: p.amountMinor,
    tipMinor: 0,
    currency: order.currency,
    reference: p.reference,
    employeeId: p.employeeId,
    cashSessionId: p.cashSessionId,
    createdAt: '2026-08-22T10:00:00.000Z',
    synced: false,
  };
}

// Contract: order-routes.ts::toSummaryResponse — captured payments only; the order closes when
// the paid sum reaches the total (LocalOrderService.recordPayment).
function summaryResponse(order: ServerOrder) {
  const totalMinor = orderResponse(order).totalMinor;
  const captured = order.payments.filter((p) => p.status === 'captured');
  const paidMinor = captured.reduce((sum, p) => sum + p.amountMinor, 0);
  return {
    totalMinor,
    paidMinor,
    remainingMinor: totalMinor - paidMinor,
    closed: totalMinor > 0 && paidMinor >= totalMinor,
    payments: captured.map((p) => paymentResponse(order, p)),
  };
}

function itemBalances(order: ServerOrder) {
  const allocatedBy = new Map<string, number>();
  for (const p of order.payments.filter((x) => x.status === 'captured')) {
    for (const a of p.allocations ?? []) {
      if (a.orderItemId) {
        allocatedBy.set(a.orderItemId, (allocatedBy.get(a.orderItemId) ?? 0) + a.amountMinor);
      }
    }
  }
  return order.items
    .filter((i) => i.status !== 'voided')
    .map((i) => {
      const allocatedMinor = allocatedBy.get(i.id) ?? 0;
      return {
        orderItemId: i.id,
        lineTotalMinor: i.lineTotalMinor,
        allocatedMinor,
        remainingMinor: i.lineTotalMinor - allocatedMinor,
      };
    });
}

function orderResponse(order: ServerOrder) {
  const live = order.items.filter((i) => i.status !== 'voided');
  return {
    id: order.id,
    // The gateway derives revision from item count rather than an optimistic-lock
    // counter (single local writer) — mirrored exactly so cart.ts sees real values.
    revision: 1 + live.length,
    status: live.some((i) => i.status === 'sent') ? 'sent' : 'open',
    currency: order.currency,
    totalMinor: live.reduce((sum, i) => sum + i.lineTotalMinor, 0),
    items: order.items.map((i) => ({
      id: i.id,
      productId: i.productId,
      productName: i.productName,
      quantity: i.quantity,
      unitPriceMinor: i.unitPriceMinor,
      lineTotalMinor: i.lineTotalMinor,
      status: i.status,
    })),
    localSequence: order.localSequence,
    synced: false,
  };
}

/** The gateway's payments column as the list routes return it (parsed); null = unknown. */
function tenderOf(scenario: BackendScenario, totalMinor: number) {
  switch (scenario.tender) {
    case 'cash':
      return [{ paymentType: 'Cash', amountMinor: totalMinor }];
    case 'card':
      return [{ paymentType: 'Card', amountMinor: totalMinor }];
    case 'mixed':
      return [
        { paymentType: 'Cash', amountMinor: 5000 },
        { paymentType: 'Card', amountMinor: totalMinor - 5000 },
      ];
    default:
      return null;
  }
}

function fiscalDocument(orderId: string, scenario: BackendScenario) {
  const succeeded = scenario.fiscalIssuance === 'succeeded';
  // Contract: apps/pos-web/src/services/fiscal.ts::FiscalDocument (snake_case — this is
  // the gateway's SQLite row shape, surfaced verbatim, NOT a camelCase cloud-api DTO).
  return {
    id: 'ffffffff-ffff-4fff-8fff-ffffffffff01',
    tenant_id: TENANT_ID,
    location_id: LOCATION_ID,
    order_id: orderId,
    invoice_type: 'Normal',
    transaction_type: 'Sale',
    total_amount_minor: 0,
    invoice_number: succeeded ? 'ABCD1234-ABCD1234-42' : null,
    verification_url: succeeded ? 'https://suf.purs.gov.rs/v/?vl=TEST' : null,
    qr_code_base64: null,
    signature: null,
    tax_items: null,
    invoice_image_base64: null,
    sdc_date_time: succeeded ? '2026-08-22T10:00:00.000Z' : null,
    referent_document_number: null,
    status: succeeded ? 'succeeded' : scenario.fiscalIssuance,
    attempt_count: 1,
    last_error: succeeded ? null : 'E2E injected fiscal failure',
    next_attempt_at: null,
    created_at: '2026-08-22T10:00:00.000Z',
    completed_at: succeeded ? '2026-08-22T10:00:00.000Z' : null,
  };
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * localStorage keys from src/utils/deviceCredential.ts. Seeding them before any page script runs
 * is the browser equivalent of "this till was paired at install time" — the state every test
 * other than the pairing specs assumes.
 */
const DEVICE_ID_KEY = 'pos_gateway_device_id';
const DEVICE_CREDENTIAL_KEY = 'pos_gateway_device_credential';
const DEVICE_TENANT_KEY = 'pos_gateway_device_tenant_id';

/**
 * Sentinel making the seed fire exactly ONCE per tab, not on every navigation.
 *
 * `addInitScript` runs before every document load, including the hard reload that
 * gatewayClient's 401 handler performs. Re-seeding there would silently resurrect the very
 * credential the app just discarded, and the revocation tests would pass for the wrong reason
 * (or, as they first did, fail confusingly). sessionStorage survives reloads within the tab and
 * is per-context, so it models "this till was paired at install time, once".
 */
const SEED_SENTINEL_KEY = 'e2e_device_credential_seeded';

async function seedDeviceCredential(page: Page): Promise<void> {
  await page.addInitScript(
    ([sentinelKey, idKey, credKey, tenantKey, deviceId, credential, tenantId]) => {
      if (sessionStorage.getItem(sentinelKey)) return;
      sessionStorage.setItem(sentinelKey, '1');
      localStorage.setItem(idKey, deviceId);
      localStorage.setItem(credKey, credential);
      // The terminal's restaurant comes from its pairing, not from the build.
      localStorage.setItem(tenantKey, tenantId);
    },
    [
      SEED_SENTINEL_KEY,
      DEVICE_ID_KEY,
      DEVICE_CREDENTIAL_KEY,
      DEVICE_TENANT_KEY,
      DEVICE_ID,
      DEVICE_CREDENTIAL,
      TENANT_ID,
    ]
  );
}

// ---------------------------------------------------------------------------
// The router
// ---------------------------------------------------------------------------

/** True for the same-origin path cloud-api is reached through (`/api/backend/...`). */
function isCloudApiPath(pathname: string): boolean {
  return pathname === CLOUD_API_PROXY_PREFIX || pathname.startsWith(`${CLOUD_API_PROXY_PREFIX}/`);
}

/** Routes the real cloud-api exposes without a session (@SkipAuth). */
const PUBLIC_CLOUD_PATHS = new Set(['/employees/verify-pin']);

async function installBackend(page: Page, backend: Backend, scenario: BackendScenario) {
  let order: ServerOrder | null = null;
  const movementNotes: string[] = [];
  let itemSeq = 0;
  let orderSeq = 0;
  // The cookie session. The real browser holds an HttpOnly cookie that JS never sees; the page
  // only ever learns the CSRF token. Modelled as one flag + one token per tab (= per test).
  let sessionActive = false;
  let csrfToken = '';
  let loginSeq = 0;
  // The last employee assertion cloud-api handed out; the gateway's void routes accept only it.
  let issuedAssertion: string | null = null;
  let issuedApproval: string | null = null;
  // Till-flow gateway state: id of the Refund that stornoed the order's receipt, and the
  // advances issued so far by key.
  let refundedBy: string | null = null;
  const advances = new Map<string, ReturnType<typeof fiscalDocument>>();

  /**
   * Contract: apps/site-gateway/src/core/employee-assertion.ts. Both void routes need an
   * X-Employee-Assertion naming the logged-in employee, and the permission for what is being
   * voided. Every refusal is a 403 (never 401, which pos-web reads as "this till is unpaired").
   * Returns true when the request may proceed; otherwise it has already answered.
   */
  async function authorizeVoid(
    route: Route,
    headers: Record<string, string>,
    permission: string
  ): Promise<boolean> {
    const presented = headers['x-employee-assertion'];
    if (!presented) {
      await json(route, 403, {
        code: 'EMPLOYEE_REQUIRED',
        error: 'Prijava zaposlenog je obavezna.',
      });
      return false;
    }
    if (presented !== issuedAssertion) {
      await json(route, 403, {
        code: 'EMPLOYEE_ASSERTION_INVALID',
        error: 'Potvrda zaposlenog nije važeća.',
      });
      return false;
    }
    const payload = JSON.parse(
      Buffer.from(presented.slice('e2e.'.length), 'base64url').toString('utf8')
    ) as { permissions: string[] };
    if (!payload.permissions.includes(permission)) {
      await json(route, 403, { code: 'PERMISSION_DENIED', error: 'Nemate dozvolu.' });
      return false;
    }
    return true;
  }

  await page.route(
    (url) => url.origin === GATEWAY_ORIGIN || isCloudApiPath(url.pathname),
    async (route) => {
      const request = route.request();
      const method = request.method();
      const url = new URL(request.url());
      const isCloudApi = isCloudApiPath(url.pathname);
      const path = isCloudApi ? url.pathname.slice(CLOUD_API_PROXY_PREFIX.length) : url.pathname;

      if (method === 'OPTIONS') {
        await route.fulfill({ status: 204, headers: CORS_HEADERS, body: '' });
        return;
      }

      const headers = request.headers();
      backend.requests.push({ method, path, url: request.url(), body: parseBody(route), headers });

      // ---- cloud-api session gate -----------------------------------------
      // Contract: the global auth guard + CsrfService in apps/cloud-api. Every route except the
      // @SkipAuth ones needs the session cookie (401 without), and a cookie-authenticated
      // mutation additionally needs the X-CSRF-Token the login/me response handed out (403
      // without). Sitting ahead of every cloud-api handler, like the real guard chain, so a
      // pos-web call that forgets the session headers fails here instead of passing silently.
      if (isCloudApi && !PUBLIC_CLOUD_PATHS.has(path)) {
        if (!sessionActive) {
          await json(route, 401, { statusCode: 401, message: 'Unauthorized' });
          return;
        }
        if (method !== 'GET' && method !== 'HEAD' && headers['x-csrf-token'] !== csrfToken) {
          await json(route, 403, { statusCode: 403, message: 'Invalid CSRF token' });
          return;
        }
      }

      // Contract: apps/cloud-api/src/modules/auth/auth.controller.ts::me. Answers the page-load
      // session probe (src/utils/sessionAuth.ts::bootstrapSession).
      if (method === 'GET' && path === '/auth/me') {
        await json(route, 200, {
          id: EMPLOYEE_ID,
          firstName: EMPLOYEE_FIRST_NAME,
          lastName: EMPLOYEE_LAST_NAME,
          email: 'marko@e2e.test',
          tenantId: TENANT_ID,
          permissions: scenario.permissions,
          tenant: { isDemo: false },
          csrfToken,
        });
        return;
      }

      // Contract: auth.controller.ts logout — clears the session cookie, 204 No Content.
      if (method === 'POST' && path === '/auth/logout') {
        sessionActive = false;
        csrfToken = '';
        issuedAssertion = null;
        await route.fulfill({ status: 204, headers: CORS_HEADERS, body: '' });
        return;
      }

      // Contract: auth.controller.ts::issueGatewayAssertion -> { assertion, expiresAt }. The real
      // one is an Ed25519-signed statement of who is at the till and which gateway-enforced
      // permissions they hold; here it is an unsigned base64url JSON carrying the same two facts,
      // which the gateway-side checks below decode.
      // Contract: cloud-api approval.controller.ts. The PIN '4821' is the supervisor's; anything else
      // is refused like a wrong or unauthorised PIN.
      if (method === 'POST' && path === '/auth/approval-assertion') {
        if (scenario.approval === 'cloud-unreachable') {
          await route.abort('connectionrefused');
          return;
        }
        const body = JSON.parse(route.request().postData() ?? '{}');
        if (scenario.approval === 'rejected' || body.pin !== '4821') {
          await json(route, 403, {
            code: 'APPROVAL_REFUSED',
            message: 'PIN nije prihvaćen ili ta osoba ne može da odobri storno.',
          });
          return;
        }
        issuedApproval = `e2e-approval.${body.documentId}`;
        await json(route, 200, {
          approval: issuedApproval,
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
        });
        return;
      }

      if (method === 'POST' && path === '/auth/gateway-assertion') {
        const payload = { employeeId: EMPLOYEE_ID, permissions: scenario.permissions };
        issuedAssertion = `e2e.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
        await json(route, 200, {
          assertion: issuedAssertion,
          expiresAt: new Date(Date.now() + 12 * 3600_000).toISOString(),
        });
        return;
      }

      // Contract: order.controller.ts::list -> the table's cloud bills (QR orders). The suite
      // models none: every bill here is a till bill the gateway holds.
      if (method === 'GET' && path === '/orders') {
        await json(route, 200, []);
        return;
      }

      // ---- site-gateway device auth ---------------------------------------
      // Contract: apps/site-gateway/src/core/device-auth.ts. A single default-deny `onRequest`
      // hook, so this gate sits ahead of EVERY gateway handler below rather than being repeated
      // per route — mirroring how the real thing is structured, and catching any future gateway
      // call in pos-web that forgets its headers.
      //
      // The exempt pairing routes (asking to be approved, adopt) are same-origin calls of the
      // gateway build, which this cross-origin fixture does not serve; the health and metrics
      // probes are also exempt but pos-web never calls them.
      if (!isCloudApi) {
        const presentedId = headers['x-device-id'];
        const presentedCredential = headers['x-device-credential'];
        const authenticated =
          !scenario.gatewayRejectsDevice &&
          presentedId === DEVICE_ID &&
          presentedCredential === DEVICE_CREDENTIAL;

        if (!authenticated) {
          // ONE uniform body for unknown / revoked / wrong — copied verbatim from the hook.
          await json(route, 401, {
            error: {
              code: 'DEVICE_UNAUTHORIZED',
              message: 'Valid X-Device-ID and X-Device-Credential headers are required',
            },
          });
          return;
        }
      }

      // ---- cloud-api ------------------------------------------------------
      // Contract: apps/cloud-api/src/modules/auth/employee.controller.ts::verifyPin
      if (method === 'POST' && path === '/employees/verify-pin') {
        if (scenario.pin === 'rejected') {
          await json(route, 200, { verified: false });
          return;
        }
        // Only a proxied (cookie-capable) client gets a session: the cookie is set and the body
        // carries csrfToken. Without X-Client-Cookie-Capable the real controller falls back to
        // the bearer shape and omits csrfToken — which pos-web treats as a failed login — so a
        // regression that stops sending the header surfaces here exactly as it would for real.
        const cookieCapable = headers['x-client-cookie-capable'] === '1';
        if (!cookieCapable) {
          await json(route, 200, {
            verified: true,
            employeeId: EMPLOYEE_ID,
            accessToken: 'e2e.access.token',
            expiresIn: 3600,
          });
          return;
        }
        loginSeq += 1;
        sessionActive = true;
        csrfToken = `e2e-csrf-${loginSeq}`;
        await json(route, 200, {
          verified: true,
          employeeId: EMPLOYEE_ID,
          expiresIn: 3600,
          csrfToken,
        });
        return;
      }

      // Contract: apps/cloud-api/src/modules/tenant/location.controller.ts::findAll
      // -> locationService.findByTenant(...) returns a bare array, NOT a paged envelope.
      if (method === 'GET' && path === '/locations') {
        await json(route, 200, [
          { id: LOCATION_ID, tenantId: TENANT_ID, name: 'Glavna lokacija', isActive: true },
        ]);
        return;
      }

      // Contract: area.controller.ts::findAll / table.controller.ts::findAll (both bare arrays;
      // /tables requires an areaId). The floor plan is the screen right after login.
      if (method === 'GET' && path === '/areas') {
        await json(route, 200, [AREA_HALL]);
        return;
      }
      if (method === 'GET' && path === '/tables') {
        const areaId = url.searchParams.get('areaId');
        await json(route, 200, areaId === AREA_HALL.id ? [TABLE_ONE] : []);
        return;
      }

      // Contract: guest-request controller GET /guest-requests -> bare array of open requests.
      if (method === 'GET' && path === '/guest-requests') {
        await json(route, 200, []);
        return;
      }

      // Contract: apps/cloud-api/src/modules/catalog/catalog.controller.ts::listCategories
      // -> bare array.
      if (method === 'GET' && path === '/catalog/categories') {
        await json(route, 200, CATEGORIES);
        return;
      }

      // Contract: apps/cloud-api/src/modules/catalog/catalog.controller.ts::listProducts
      // -> { data, meta: { page, limit, total } }. NOTE this is the products envelope;
      // GET /notifications uses a DIFFERENT one ({ items, total, page, pageSize, pageCount },
      // see notifications.controller.ts) — pos-web never calls that endpoint.
      if (method === 'GET' && path === '/catalog/products') {
        await json(route, 200, {
          data: PRODUCTS,
          meta: { page: 1, limit: 500, total: PRODUCTS.length },
        });
        return;
      }

      // Contract: apps/cloud-api/src/modules/payments/payment.controller.ts::listCashSessions
      // -> PaymentController.paginate envelope { items, total, page, pageSize, pageCount };
      // guarded by payments.view, which the waiter role does not have (403).
      if (method === 'GET' && path === '/payments/cash-sessions') {
        if (scenario.cashSession === 'forbidden') {
          await json(route, 403, { statusCode: 403, message: 'Forbidden' });
          return;
        }
        const items =
          scenario.cashSession === 'open'
            ? [
                {
                  id: CASH_SESSION_ID,
                  locationId: LOCATION_ID,
                  status: 'open',
                  openedAt: '2026-08-22T08:00:00.000Z',
                  closedAt: null,
                },
              ]
            : [];
        await json(route, 200, { items, total: items.length, page: 1, pageSize: 50, pageCount: 1 });
        return;
      }

      // Contract: payment.controller.ts::createCashMovement -> 201 with the movement row.
      if (method === 'POST' && path === `/payments/cash-sessions/${CASH_SESSION_ID}/movements`) {
        const posted = parseBody(route) as { note?: string } | null;
        if (posted?.note) movementNotes.push(posted.note);
        await json(route, 201, { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01' });
        return;
      }

      // The till re-reads the shift's movements before offering or posting a storno payout.
      if (method === 'GET' && path === `/payments/cash-sessions/${CASH_SESSION_ID}/movements`) {
        const items = movementNotes.map((note, i) => ({ id: `m${i}`, type: 'refund', note }));
        await json(route, 200, {
          items,
          total: items.length,
          page: 1,
          pageSize: 200,
          pageCount: 1,
        });
        return;
      }

      // Contract: apps/site-gateway/src/components/orders/order-routes.ts
      // (POST /orders/:localOrderId/items/:itemId/void) -> 200 toOrderResponse. cart.ts::
      // removeItem moved here from cloud-api's PATCH (commit 7d8ae1d) so the gateway's own
      // total — the figure payments and the fiscal receipt are checked against — drops the line.
      const voidMatch =
        method === 'POST' ? /^\/orders\/[^/]+\/items\/([^/]+)\/void$/.exec(path) : null;
      if (voidMatch) {
        if (!order) {
          await json(route, 404, { error: 'Porudžbina nije pronađena' });
          return;
        }
        const item = order.items.find((i) => i.id === voidMatch[1]);
        // A pending line is taken back by whoever may add lines; a sent one needs its own key.
        const needed = item?.status === 'sent' ? 'orders.cancel_sent_item' : 'orders.add_item';
        if (!(await authorizeVoid(route, headers, needed))) return;
        if (item) item.status = 'voided';
        await json(route, 200, orderResponse(order));
        return;
      }

      // ---- site-gateway ---------------------------------------------------
      // Contract: apps/site-gateway/src/components/orders/order-routes.ts (POST /orders).
      // The GATEWAY still requires tenantId+locationId in the body (it has no auth context
      // to derive them from) — unlike cloud-api's POST /orders, which ignores a body
      // tenantId and uses request.tenantId. pos-web posts orders to the gateway.
      if (method === 'POST' && path === '/orders') {
        if (scenario.createOrderDelayMs > 0) await delay(scenario.createOrderDelayMs);
        const body = parseBody(route) as { id?: string; currency?: string } | null;
        orderSeq += 1;
        // Honour the client-generated `id` — it IS the durable order identity and the
        // gateway's idempotency key.
        order = {
          id: body?.id ?? `order-${orderSeq}`,
          currency: body?.currency ?? 'RSD',
          localSequence: orderSeq,
          items: [],
          payments: [],
        };
        await json(route, 201, {
          id: order.id,
          revision: 1,
          status: 'open',
          currency: order.currency,
          totalMinor: 0,
          items: [],
          localSequence: order.localSequence,
          synced: false,
        });
        return;
      }

      // Contract: order-routes.ts GET /orders/open?tableId -> { order, orders } (oldest first);
      // the till calls it when it re-opens an OCCUPIED table. `order` carries the same shape as
      // POST /orders' response.
      if (method === 'GET' && path === '/orders/open') {
        const open = order && order.items.some((i) => i.status !== 'voided') ? [order] : [];
        const orders = open.map((o) => orderResponse(o));
        await json(route, 200, { order: orders[0] ?? null, orders });
        return;
      }

      // Contract: order-routes.ts POST /orders/:id/adopt — takes over a cloud-only (QR) bill. This
      // suite models no cloud bills, so the gateway can only refuse, in its uniform shape.
      if (method === 'POST' && /^\/orders\/[^/]+\/adopt$/.test(path)) {
        await json(route, 404, { error: 'Porudžbina nije pronađena', code: 'ORDER_NOT_FOUND' });
        return;
      }

      // Contract: order-routes.ts (POST /orders/:localOrderId/items) -> 201 toOrderResponse
      if (method === 'POST' && /^\/orders\/[^/]+\/items$/.test(path)) {
        const body = parseBody(route) as {
          id?: string;
          productId?: string;
          productName?: string;
          quantity?: number;
          unitPriceMinor?: number;
        } | null;
        if (!order) {
          await json(route, 404, { error: 'Order not found' });
          return;
        }
        itemSeq += 1;
        const quantity = body?.quantity ?? 1;
        const unitPriceMinor = body?.unitPriceMinor ?? 0;
        order.items.push({
          id: body?.id ?? `item-${itemSeq}`,
          productId: body?.productId ?? null,
          productName: body?.productName ?? 'Nepoznato',
          quantity,
          unitPriceMinor,
          lineTotalMinor: quantity * unitPriceMinor,
          status: 'pending',
        });
        await json(route, 201, orderResponse(order));
        return;
      }

      // Contract: order-routes.ts (POST /orders/:localOrderId/send-to-kitchen) -> 200
      if (method === 'POST' && /^\/orders\/[^/]+\/send-to-kitchen$/.test(path)) {
        if (!order) {
          await json(route, 404, { error: 'Order not found' });
          return;
        }
        for (const item of order.items) {
          if (item.status === 'pending') item.status = 'sent';
        }
        await json(route, 200, orderResponse(order));
        return;
      }

      // Contract: order-routes.ts (GET /orders/:localOrderId/payments) -> toSummaryResponse.
      if (method === 'GET' && /^\/orders\/[^/]+\/payments$/.test(path)) {
        if (!order) {
          await json(route, 404, { error: 'Porudžbina nije pronađena' });
          return;
        }
        await json(route, 200, summaryResponse(order));
        return;
      }

      // Contract: GET /orders/:id/item-balances (cloud-api order controller, mirrored by the
      // gateway) -> [{ orderItemId, lineTotalMinor, allocatedMinor, remainingMinor }], one row per
      // live line. allocatedMinor sums the captured payments' allocations on that line.
      if (method === 'GET' && /^\/orders\/[^/]+\/item-balances$/.test(path)) {
        if (!order) {
          await json(route, 404, { error: 'Porudžbina nije pronađena' });
          return;
        }
        await json(route, 200, itemBalances(order));
        return;
      }

      // Contract: order-routes.ts (POST /orders/:localOrderId/payments) -> 201
      // { ...toPaymentResponse, summary }. Cash and card; business refusals are 409 with a
      // `code` (sendGuardError), and a repeated `id` is an idempotent replay.
      if (method === 'POST' && /^\/orders\/[^/]+\/payments$/.test(path)) {
        const body = parseBody(route) as {
          id?: string;
          methodType?: 'cash' | 'card';
          amountMinor?: number;
          reference?: string;
          employeeId?: string;
          cashSessionId?: string;
          allocations?: Array<{ orderItemId?: string; amountMinor: number }>;
        } | null;
        if (!order) {
          await json(route, 404, { error: 'Porudžbina nije pronađena' });
          return;
        }
        const replay = order.payments.find((p) => p.id === body?.id);
        if (replay) {
          await json(route, 201, {
            ...paymentResponse(order, replay),
            summary: summaryResponse(order),
          });
          return;
        }
        const before = summaryResponse(order);
        if (before.closed) {
          await json(route, 409, { error: 'Račun je plaćen', code: 'ORDER_CLOSED' });
          return;
        }
        const amountMinor = body?.amountMinor ?? 0;
        if (amountMinor > before.remainingMinor) {
          await json(route, 409, {
            error: 'Iznos premašuje preostali dug',
            code: 'OVERPAYMENT',
            remainingMinor: before.remainingMinor,
          });
          return;
        }
        // Contract: allocations sum to the amount and none may exceed what its line still owes
        // (the real routes answer 409 for both).
        const allocations = body?.allocations;
        if (allocations && allocations.length > 0) {
          const allocated = allocations.reduce((sum, a) => sum + a.amountMinor, 0);
          if (allocated !== amountMinor) {
            await json(route, 409, {
              error: 'Raspodela se ne slaže sa iznosom',
              code: 'ALLOCATION_SUM_MISMATCH',
            });
            return;
          }
          const owed = new Map(itemBalances(order).map((b) => [b.orderItemId, b.remainingMinor]));
          if (allocations.some((a) => a.amountMinor > (owed.get(a.orderItemId ?? '') ?? 0))) {
            await json(route, 409, {
              error: 'Stavka je već plaćena',
              code: 'ALLOCATION_EXCEEDS_REMAINING',
            });
            return;
          }
        }
        const payment: ServerPayment = {
          id: body?.id ?? `payment-${order.payments.length + 1}`,
          methodType: body?.methodType ?? 'cash',
          status: 'captured',
          amountMinor,
          reference: body?.reference ?? null,
          employeeId: body?.employeeId ?? EMPLOYEE_ID,
          cashSessionId: body?.cashSessionId ?? null,
          ...(allocations && allocations.length > 0 ? { allocations } : {}),
        };
        order.payments.push(payment);
        await json(route, 201, {
          ...paymentResponse(order, payment),
          summary: summaryResponse(order),
        });
        return;
      }

      // Contract: order-routes.ts (POST /orders/:localOrderId/payments/:paymentId/void)
      // -> { payment, summary }; refused with 409 ORDER_CLOSED once the bill is closed.
      const paymentVoid =
        method === 'POST' ? /^\/orders\/[^/]+\/payments\/([^/]+)\/void$/.exec(path) : null;
      if (paymentVoid) {
        if (!(await authorizeVoid(route, headers, 'payments.void'))) return;
        const payment = order?.payments.find((p) => p.id === paymentVoid[1]);
        if (!order || !payment) {
          await json(route, 404, { error: 'Plaćanje nije pronađeno', code: 'PAYMENT_NOT_FOUND' });
          return;
        }
        if (summaryResponse(order).closed) {
          await json(route, 409, { error: 'Račun je plaćen', code: 'ORDER_CLOSED' });
          return;
        }
        payment.status = 'voided';
        await json(route, 200, {
          payment: paymentResponse(order, payment),
          summary: summaryResponse(order),
        });
        return;
      }

      // Contract: apps/site-gateway/src/components/fiscal/fiscal-routes.ts
      // GET /fiscal/profiles -> { profiles: [...], effectiveComplianceMode } (snake_case rows).
      if (method === 'GET' && path === '/fiscal/profiles') {
        await json(route, 200, {
          // The authoritative field, which also covers the no-profile case. pos-web must prefer
          // this over re-deriving a default from `profiles`.
          effectiveComplianceMode: scenario.fiscalComplianceMode,
          ...(scenario.stornoApprovalThresholdMinor === null
            ? {}
            : { stornoApprovalThresholdMinor: scenario.stornoApprovalThresholdMinor }),
          profiles: [
            {
              id: '77777777-7777-4777-8777-777777777777',
              tenant_id: TENANT_ID,
              location_id: LOCATION_ID,
              provider: 'e2e',
              base_url: null,
              api_key_ref: null,
              pfr_type: 'vpfr',
              business_name: 'E2E Kafana',
              tin: '100000000',
              active: 1,
              fiscal_compliance_mode: scenario.fiscalComplianceMode,
              created_at: '2026-08-22T10:00:00.000Z',
              updated_at: '2026-08-22T10:00:00.000Z',
            },
          ],
        });
        return;
      }

      // Contract: fiscal-routes.ts POST /fiscal/invoices -> { document }.
      // 201 = already succeeded, 202 = accepted and will be retried in the background.
      if (method === 'POST' && path === '/fiscal/invoices') {
        if (scenario.fiscalIssuance === 'gateway-unreachable') {
          // A genuine transport failure — issueFiscalInvoice() throws and PaymentPage
          // falls into resolveFiscalUiOutcomeForError().
          await route.abort('connectionrefused');
          return;
        }
        // Mirrors fiscal-routes.ts's PAYMENTS_TOTAL_MISMATCH guard, so a client that sends
        // tenders not adding up to the total fails here the way it would on the real gateway.
        const invoice = parseBody(route) as {
          totalAmountMinor?: number;
          payments?: Array<{ amountMinor: number }>;
        } | null;
        const tendered = (invoice?.payments ?? []).reduce((sum, p) => sum + p.amountMinor, 0);
        if (tendered !== invoice?.totalAmountMinor) {
          await json(route, 400, {
            error: 'Zbir plaćanja ne odgovara ukupnom iznosu računa',
            code: 'PAYMENTS_TOTAL_MISMATCH',
          });
          return;
        }
        const document = fiscalDocument(order?.id ?? 'unknown', scenario);
        const advanceBody = invoice as { invoiceType?: string; orderId?: string } | null;
        if (advanceBody?.invoiceType === 'Advance' && advanceBody.orderId) {
          const advance = {
            ...document,
            order_id: advanceBody.orderId,
            invoice_type: 'Advance',
            total_amount_minor: invoice?.totalAmountMinor ?? 0,
          };
          advances.set(advanceBody.orderId, advance);
          await json(route, scenario.fiscalIssuance === 'succeeded' ? 201 : 202, {
            document: advance,
          });
          return;
        }
        await json(route, scenario.fiscalIssuance === 'succeeded' ? 201 : 202, { document });
        return;
      }

      // Contract (spec 2026-12-08 section 3): GET /fiscal/invoices?orderId= -> { documents },
      // each row the gateway row plus refundedBy. An advance key lists the advance itself.
      if (method === 'GET' && path === '/fiscal/invoices') {
        const orderId = url.searchParams.get('orderId') ?? '';
        if (!orderId) {
          // Recent documents of the location, newest first: advances issued so far, then the
          // closed bill's receipt (a bill that is no longer open on the till).
          const closed = {
            ...fiscalDocument('closed-order', { ...scenario, fiscalIssuance: 'succeeded' }),
            total_amount_minor: 12000,
            payments: tenderOf(scenario, 12000),
            refundedBy,
          };
          const advanceDocs = [...advances.values()]
            .reverse()
            .map((d) => ({ ...d, refundedBy: null }));
          await json(route, 200, { documents: [...advanceDocs, closed] });
          return;
        }
        const advance = advances.get(orderId);
        const documents = advance
          ? [{ ...advance, refundedBy }]
          : orderId === order?.id
            ? [
                {
                  ...fiscalDocument(orderId, { ...scenario, fiscalIssuance: 'succeeded' }),
                  total_amount_minor: 12000,
                  payments: tenderOf(scenario, 12000),
                  refundedBy,
                },
              ]
            : [];
        await json(route, 200, { documents });
        return;
      }

      // Contract: POST /fiscal/invoices/:id/refund|copy -> { document } (201 / 202).
      const till = /^\/fiscal\/invoices\/([^/]+)\/(refund|copy)$/.exec(path);
      if (method === 'POST' && till) {
        // Like the void routes: no cloud-signed assertion naming the employee, no storno or copy.
        if (
          !headers['x-employee-assertion'] ||
          headers['x-employee-assertion'] !== issuedAssertion
        ) {
          await json(route, 403, {
            code: 'EMPLOYEE_REQUIRED',
            error: 'Prijava zaposlenog je obavezna.',
          });
          return;
        }
        // Like the real gateway: a storno above the threshold needs this document's approval.
        if (
          till[2] === 'refund' &&
          scenario.stornoApprovalThresholdMinor !== null &&
          12000 > scenario.stornoApprovalThresholdMinor &&
          headers['x-approval-assertion'] !== `e2e-approval.${till[1]}`
        ) {
          await json(route, 403, {
            code: 'APPROVAL_REQUIRED',
            error: 'Za ovaj storno je potrebno odobrenje supervizora.',
          });
          return;
        }
        if (scenario.tillFlow === 'gateway-unreachable') {
          await route.abort('connectionrefused');
          return;
        }
        const succeeded = scenario.tillFlow === 'succeeded';
        const document = {
          ...fiscalDocument(order?.id ?? 'unknown', {
            ...scenario,
            fiscalIssuance: scenario.tillFlow,
          }),
          id:
            till[2] === 'refund'
              ? 'ffffffff-ffff-4fff-8fff-ffffffffff02'
              : 'ffffffff-ffff-4fff-8fff-ffffffffff03',
          invoice_type: till[2] === 'copy' ? 'Copy' : 'Normal',
          transaction_type: till[2] === 'refund' ? 'Refund' : 'Sale',
          invoice_number: succeeded ? 'ABCD1234-ABCD1234-43' : null,
          referent_document_number: 'ABCD1234-ABCD1234-42',
          // A full-row response carries the stored JSON text, as the real gateway does.
          payments: JSON.stringify(tenderOf(scenario, 12000)),
        };
        if (till[2] === 'refund' && scenario.tillFlow !== 'failed_terminal') {
          refundedBy = document.id;
        }
        await json(route, succeeded ? 201 : 202, { document });
        return;
      }

      // Contract: apps/site-gateway/src/components/print/print-routes.ts
      if (method === 'GET' && path === '/printers') {
        await json(route, 200, {
          printers:
            scenario.printer === 'none'
              ? []
              : [
                  {
                    id: PRINTER_ID,
                    name: 'Kasa 1',
                    location_id: LOCATION_ID,
                    connection_type: 'network',
                    connection_target: '127.0.0.1:9100',
                    paper_width: 80,
                    is_default: 1,
                    active: 1,
                  },
                ],
        });
        return;
      }

      if (method === 'POST' && path === '/print/jobs') {
        await json(route, 201, {
          job: {
            id: '88888888-8888-4888-8888-888888888888',
            status: 'queued',
            document_type: 'receipt',
            document_id: order?.id ?? 'unknown',
            printer_id: PRINTER_ID,
          },
        });
        return;
      }

      // Anything not explicitly modelled fails loudly rather than silently 200-ing.
      await json(route, 501, {
        error: `e2e backend fixture has no handler for ${method} ${path}`,
      });
    }
  );
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

export const test = base.extend<{ backend: Backend }>({
  // `auto: true` is load-bearing, not decoration. Without it the fixture is only
  // constructed for tests that name `backend` in their destructured arguments, so a test
  // written as `({ page })` would install NO routes and quietly talk to the real network —
  // which in this environment means every call fails and the test asserts against an
  // error banner it never intended to produce. Interception must be a property of the
  // suite, not of how an individual test happens to spell its arguments.
  backend: [
    async ({ page }, use) => {
      const scenario: BackendScenario = { ...DEFAULT_SCENARIO };
      const requests: RecordedRequest[] = [];

      const backend: Backend = {
        scenario,
        requests,
        isMocked: !USE_REAL_BACKEND,
        countOf: (method, path) =>
          requests.filter((r) => r.method === method && r.path === path).length,
        matching: (method, path) => requests.filter((r) => r.method === method && r.path === path),
        // A LATER addInitScript runs after the earlier one, so this wins over the seed. It
        // claims the same sentinel, so it too runs only on the first load — otherwise a
        // terminal that pairs during the test would be un-paired again by the next reload.
        unpairTerminal: async () => {
          await page.addInitScript(
            ([sentinelKey, idKey, credKey]) => {
              if (sessionStorage.getItem(sentinelKey) === 'unpaired') return;
              sessionStorage.setItem(sentinelKey, 'unpaired');
              localStorage.removeItem(idKey);
              localStorage.removeItem(credKey);
            },
            [SEED_SENTINEL_KEY, DEVICE_ID_KEY, DEVICE_CREDENTIAL_KEY]
          );
        },
      };

      if (!USE_REAL_BACKEND) {
        // Deliberately NOT done against a real backend: there the credential has to come from a
        // real redemption against a real gateway, and a planted fake would only produce 401s.
        await seedDeviceCredential(page);
        await installBackend(page, backend, scenario);
      }

      await use(backend);
    },
    { auto: true },
  ],
});

export { expect };
