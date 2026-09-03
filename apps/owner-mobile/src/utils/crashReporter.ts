/**
 * Client crash reporting seam.
 *
 * ─── Why a seam and not Sentry ───────────────────────────────────────────────
 *
 * There is no Sentry account, no DSN and no network egress in this environment,
 * so a `Sentry.init()` call would be unverifiable ceremony: it would look like
 * observability in review and report nothing in production. What IS verifiable
 * today is the part that actually decides whether crash reporting is safe and
 * useful — the payload shape, the redaction, the dedupe key, the offline queue
 * and the failure behaviour. That is what lives here, and all of it is unit
 * tested. Swapping `httpTransport` for a vendor SDK later is a one-line change.
 *
 * ─── The endpoint does not exist yet ─────────────────────────────────────────
 *
 * cloud-api has NO crash-ingest route (verified: no controller under
 * apps/cloud-api/src/modules/** handles one). This module therefore ships
 * DISABLED BY DEFAULT — `createCrashReporter()` with no `endpoint` installs
 * `noopTransport` and never touches the network, so no build starts spraying
 * 404s at an API that has never heard of it. The route contract cloud-api must
 * implement is documented in docs/crash-reporting.md; `httpTransport` is
 * written against that contract and is exercised by tests with a fake fetch.
 *
 * ─── What may leave the device ───────────────────────────────────────────────
 *
 * A crash payload naturally wants everything, and everything is exactly what
 * this app must not send: the session token lives in expo-secure-store, tenant
 * ids sit in every deep link, this app was previously found logging deep-link
 * params verbatim, and stack frames quote source text that can contain any of
 * them. The rules, in order of strength:
 *
 *   1. ALLOWLIST at construction (the strong control). `buildCrashReport`
 *      enumerates every field it emits. It never reads `localStorage`, never
 *      reads cookies, never accepts a "user" or "tenant" object, and has no
 *      `extra`/`metadata` escape hatch a future caller could stuff a token
 *      into. A secret cannot be redacted out of a field that does not exist.
 *
 *   2. DENYLIST at the sink (defence in depth), byte-for-byte the same
 *      vocabulary as apps/cloud-api/src/common/logging/redaction.ts: the same
 *      JWT-anywhere rule, the same `Bearer …` rule, the same sensitive
 *      query-parameter names. Deliberately not a second vocabulary — a
 *      divergence between the two lists is a leak waiting to happen.
 *
 *   3. The route is TEMPLATED, not scrubbed. Query string and fragment are
 *      dropped wholesale (not redacted — dropped), and identifier-shaped path
 *      segments become `:id`. `/tenants/9f1c…/orders/4821` reports as
 *      `/tenants/:id/orders/:id`, which removes the tenant id AND is a better
 *      grouping key than the literal URL ever was.
 */

/* ────────────────────────────── payload ────────────────────────────────── */

export const CRASH_REPORT_SCHEMA_VERSION = 1;

/** Everything — and only what — leaves the device. */
export interface CrashReport {
  schemaVersion: typeof CRASH_REPORT_SCHEMA_VERSION;
  /** Which client crashed. Constant per app; never user-derived. */
  app: string;
  /** Build version, from config.app.version. */
  appVersion: string;
  /** ISO-8601, client clock. Server should record its own receipt time too. */
  occurredAt: string;
  error: {
    name: string;
    message: string;
    /** Redacted and length-capped. Absent if the throw had no stack. */
    stack?: string;
  };
  /** React's component stack from componentDidCatch, redacted and capped. */
  componentStack?: string;
  context: {
    /** Templated path only — no query, no fragment, no ids. */
    route: string;
    /** Coarse client fingerprint for reproducing. Not an identifier. */
    userAgent?: string;
    viewport?: { width: number; height: number };
    /** navigator.onLine at throw time — distinguishes "app bug" from "no wifi". */
    online?: boolean;
  };
  /**
   * Stable dedupe key. Lets the server collapse "this crashed 400 times on one
   * tablet during one shift" into one incident with a count.
   */
  fingerprint: string;
}

/* ───────────────────────────── redaction ───────────────────────────────── */

export const REDACTED = '[REDACTED]';

/**
 * Query-parameter names stripped out of any URL that survives into free text.
 * Kept identical to SENSITIVE_QUERY_PARAMS in
 * apps/cloud-api/src/common/logging/redaction.ts.
 */
const SENSITIVE_QUERY_PARAMS = [
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'auth',
  'authorization',
  'credential',
  'password',
  'passwd',
  'pin',
  'otp',
  'secret',
  'key',
  'apikey',
  'api_key',
  'signature',
  'sig',
  'x-amz-signature',
  'x-amz-credential',
];

const QUERY_PARAM_RE = new RegExp(
  `([?&])(${SENSITIVE_QUERY_PARAMS.map((p) => p.replace(/[-[\]{}()*+?.\\^$|]/g, '\\$&')).join(
    '|'
  )})=([^&#\\s"']*)`,
  'gi'
);

/**
 * A compact JWS/JWT. Matches on the `eyJ` header prefix rather than "three
 * dot-separated blobs" so it does not eat version strings or file paths.
 * Identical to JWT_RE in cloud-api's redaction module — this is the rule that
 * catches `localStorage.auth_token` if it ever appears inside an error message
 * or a stack frame's quoted source.
 */
const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g;

/** `Authorization: Bearer <anything>` rendered into a string. */
const BEARER_RE = /\b(Bearer|Basic|Digest)\s+[A-Za-z0-9._~+/=-]{6,}/gi;

/**
 * Scrubs secret-SHAPED substrings out of free text: error messages, stacks,
 * component stacks. Same three rules, same order, as cloud-api's `redactText`.
 */
export function redactText(text: string): string {
  return text
    .replace(QUERY_PARAM_RE, `$1$2=${REDACTED}`)
    .replace(JWT_RE, REDACTED)
    .replace(BEARER_RE, (_m, scheme: string) => `${scheme} ${REDACTED}`);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Opaque high-entropy segment (base64url-ish, long) — order ids, nonces. */
const OPAQUE_SEGMENT_RE = /^[A-Za-z0-9_-]{24,}$/;

/**
 * Turns a live URL into a reportable route template.
 *
 * Query and fragment are DISCARDED, not redacted: `?table=12&waiter=Ana` holds
 * no secret by the denylist's standard but is still per-shift personal data
 * that no crash report needs. Dropping is the only rule that cannot be got
 * wrong by someone adding a new parameter later.
 */
export function redactRoute(rawUrl: string): string {
  let path = rawUrl;

  // Strip the scheme, and the authority ONLY where an authority exists.
  //
  // `https://pos.example.rs/orders` → the host must go. But owner-mobile's
  // deep links are `ugostiteljski://reports/<id>` — a custom scheme with no
  // authority component, where the segment after `://` is the first piece of
  // the route. Treating it as a host silently ate it and reported every deep
  // link as `/:id`, which is exactly the kind of quiet mangling that makes a
  // crash report useless. Only http/https are assumed to carry an authority.
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(path);
  if (scheme) {
    const name = (scheme[1] ?? '').toLowerCase();
    const rest = path.slice(scheme[0].length);
    if (name === 'http' || name === 'https') {
      const slash = rest.indexOf('/');
      path = slash === -1 ? '/' : rest.slice(slash);
    } else {
      path = `/${rest}`;
    }
  }
  // Drop fragment then query, wholesale. Written with indexOf rather than
  // split() so it typechecks under `noUncheckedIndexedAccess` (kds-web).
  const hashAt = path.indexOf('#');
  if (hashAt !== -1) path = path.slice(0, hashAt);
  const queryAt = path.indexOf('?');
  if (queryAt !== -1) path = path.slice(0, queryAt);
  if (path === '') return '/';

  const templated = path
    .split('/')
    .map((segment) => {
      if (segment === '') return segment;
      if (UUID_RE.test(segment)) return ':id';
      if (/^\d+$/.test(segment)) return ':id';
      if (OPAQUE_SEGMENT_RE.test(segment)) return ':id';
      return segment;
    })
    .join('/');

  return redactText(templated);
}

/** Hard caps. A crash report is a signal, not a core dump. */
const MAX_MESSAGE_CHARS = 1_000;
const MAX_STACK_CHARS = 4_000;
const MAX_COMPONENT_STACK_CHARS = 2_000;

function cap(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… [truncated]`;
}

/* ─────────────────── server-format sanitization ─────────────────────────── */

/**
 * Byte-for-byte the same pattern as ERROR_NAME_RE in
 * apps/cloud-api/src/modules/telemetry/crash-report.dto.ts. A report whose
 * `error.name` fails this gets a 400 from the server — which, per the
 * client/server contract, is PERMANENTLY settled and never retried. Enforcing
 * this client-side is the only way to avoid silently losing that report.
 */
const SERVER_ERROR_NAME_RE = /^[A-Za-z0-9_. :-]{1,200}$/;
/** Byte-for-byte the same pattern as APP_VERSION_RE in the same DTO. */
const SERVER_APP_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,49}$/;

/**
 * Bounds `error.name` to what the server accepts: strip any character
 * outside the allowed set, cap to 200 chars, fall back to `'Error'` if
 * nothing usable survives.
 */
function sanitizeErrorName(name: string): string {
  if (SERVER_ERROR_NAME_RE.test(name)) return name;
  const stripped = name.replace(/[^A-Za-z0-9_. :-]/g, '-').slice(0, 200);
  return SERVER_ERROR_NAME_RE.test(stripped) ? stripped : 'Error';
}

/**
 * Bounds `appVersion` to what the server accepts: strip any character
 * outside the allowed set, drop any leading non-alphanumeric characters (the
 * server requires the first character to be alphanumeric), cap to 50 chars,
 * fall back to `'unknown'` if nothing usable survives.
 */
function sanitizeAppVersion(version: string): string {
  if (SERVER_APP_VERSION_RE.test(version)) return version;
  const stripped = version
    .replace(/[^A-Za-z0-9._+-]/g, '')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 50);
  return SERVER_APP_VERSION_RE.test(stripped) ? stripped : 'unknown';
}

/* ──────────────────────────── fingerprint ──────────────────────────────── */

/** FNV-1a, 32-bit. Not cryptographic — this is a grouping key, not a secret. */
function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Groups by what stays constant across occurrences: app, error identity and the
 * throwing site. The message is included but with digit runs collapsed, so
 * "Order 4821 not found" and "Order 4822 not found" are one incident.
 */
export function crashFingerprint(
  app: string,
  errorName: string,
  message: string,
  route: string,
  stack?: string
): string {
  const topFrame =
    stack
      ?.split('\n')
      .find((l) => /\bat\b|@/.test(l))
      ?.trim() ?? '';
  const normalizedMessage = message.replace(/\d+/g, '#');
  return fnv1a([app, errorName, normalizedMessage, route, topFrame].join('|'));
}

/* ─────────────────────────── report builder ────────────────────────────── */

export interface BuildCrashReportInput {
  app: string;
  appVersion: string;
  error: unknown;
  componentStack?: string;
  /** Injected for tests; defaults to the live location/navigator/window. */
  now?: () => Date;
  url?: string;
  userAgent?: string;
  viewport?: { width: number; height: number };
  online?: boolean;
}

/**
 * The allowlist. Every field on the wire is produced here, by name. There is
 * deliberately no `extra` parameter: an open map is how tokens and tenant ids
 * end up in crash reports.
 */
export function buildCrashReport(input: BuildCrashReportInput): CrashReport {
  const err =
    input.error instanceof Error
      ? input.error
      : new Error(typeof input.error === 'string' ? input.error : 'Unknown non-Error throw');

  const route = redactRoute(input.url ?? '/');
  const message = cap(redactText(err.message ?? ''), MAX_MESSAGE_CHARS);
  const stack = err.stack ? cap(redactText(err.stack), MAX_STACK_CHARS) : undefined;
  const errorName = sanitizeErrorName(err.name || 'Error');
  const appVersion = sanitizeAppVersion(input.appVersion);

  const report: CrashReport = {
    schemaVersion: CRASH_REPORT_SCHEMA_VERSION,
    app: input.app,
    appVersion,
    occurredAt: (input.now?.() ?? new Date()).toISOString(),
    error: { name: errorName, message, ...(stack ? { stack } : {}) },
    context: {
      route,
      ...(input.userAgent ? { userAgent: cap(redactText(input.userAgent), 256) } : {}),
      ...(input.viewport ? { viewport: input.viewport } : {}),
      ...(input.online === undefined ? {} : { online: input.online }),
    },
    fingerprint: crashFingerprint(input.app, errorName, message, route, err.stack),
  };

  if (input.componentStack) {
    report.componentStack = cap(redactText(input.componentStack), MAX_COMPONENT_STACK_CHARS);
  }

  return report;
}

/* ───────────────────────────── transports ─────────────────────────────── */

/**
 * `{ outcome: 'settled' }` → the report is resolved one way or another; drop
 * it, never retry (this includes ordinary 4xx rejections and 2xx success).
 *
 * `{ outcome: 'retry', retryAfterMs? }` → transient; the reporter may queue
 * it and retry later. `retryAfterMs`, when present, comes from a `429`'s
 * `Retry-After` header and is a FLOOR on the next attempt, not the delay
 * itself — see `computeRetryDelayMs`.
 *
 * Widened from a bare `Promise<boolean>` so `flush()` can tell a `429` (retry
 * with the server's own hint) apart from a `5xx`/network error (retry with no
 * hint) — a boolean could not carry `Retry-After` at all.
 */
export type CrashTransportResult =
  { outcome: 'settled' } | { outcome: 'retry'; retryAfterMs?: number };

export type CrashTransport = (report: CrashReport) => Promise<CrashTransportResult>;

const SETTLED: CrashTransportResult = { outcome: 'settled' };
const RETRY: CrashTransportResult = { outcome: 'retry' };

/** Default. Reports nothing, fails never, queues nothing. */
export const noopTransport: CrashTransport = async () => SETTLED;

export interface HttpTransportOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Ceiling for both a parsed `Retry-After` and the default backoff. */
const RETRY_CEILING_MS = 30 * 60 * 1000; // 30 minutes

/**
 * Parses a `Retry-After` header in either form RFC 9110 allows: an integer
 * number of delta-seconds, or an HTTP-date. Clamped to `RETRY_CEILING_MS` so
 * a misconfigured or hostile response cannot park the client indefinitely.
 * Returns `undefined` when the header is absent or neither form parses —
 * callers fall back to the jittered default delay in that case.
 */
export function parseRetryAfterMs(
  header: string | null | undefined,
  now: () => Date = () => new Date()
): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (trimmed === '') return undefined;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return undefined;
    return Math.min(Math.max(seconds, 0) * 1000, RETRY_CEILING_MS);
  }

  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return undefined;
  const deltaMs = parsed - now().getTime();
  return Math.min(Math.max(deltaMs, 0), RETRY_CEILING_MS);
}

/**
 * Posts one report to the documented cloud-api route.
 *
 * Behaviour is chosen for the failure modes that will actually happen:
 *
 *   • `429` — rate limited. This means "retry later", not "rejected" (see
 *     docs/crash-reporting.md). Returns `retry`, carrying `Retry-After` when
 *     the server sent one. Grouping this into the 4xx-is-permanent bucket
 *     used to silently drop exactly the reports the offline queue exists to
 *     preserve, once a café's five tills flushed ~100 queued reports from one
 *     NAT address after an outage.
 *   • other 4xx — not implemented (404, today's reality) or the payload was
 *     rejected. Returns `settled`: drop it. Retrying a permanent rejection
 *     forever would grow the queue without bound and hammer the API on every
 *     reconnect.
 *   • network error / timeout / 5xx — the café's uplink is down or the API is
 *     sick. Returns `retry` with no hint. This is the case the queue exists
 *     for.
 *
 * `credentials: 'omit'` is load-bearing: it guarantees no session cookie rides
 * along, so crash ingest can stay an unauthenticated endpoint without becoming
 * a second way to leak the operator's session.
 */
export function httpTransport(
  endpoint: string,
  options: HttpTransportOptions = {}
): CrashTransport {
  const doFetch = options.fetchImpl ?? globalThis.fetch?.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? 5_000;

  return async (report) => {
    if (!doFetch) return RETRY;
    const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
    try {
      const response = await doFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(report),
        credentials: 'omit',
        // The tab may be unloading right after a crash; keepalive lets the
        // request outlive the document.
        keepalive: true,
        signal: controller?.signal,
      });
      if (response.status === 429) {
        const retryAfterMs = parseRetryAfterMs(
          (response as { headers?: { get?: (name: string) => string | null } }).headers?.get?.(
            'Retry-After'
          ) ?? null
        );
        return retryAfterMs === undefined ? RETRY : { outcome: 'retry', retryAfterMs };
      }
      if (response.status >= 400 && response.status < 500) return SETTLED; // permanent
      return response.ok ? SETTLED : RETRY; // 5xx
    } catch {
      return RETRY; // network error / timeout
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

/**
 * Full-jitter exponential backoff (base 30s, ceiling 30 minutes — PLAN.md R4
 * point 3): a random delay in `[0, cap]`, where `cap` doubles per attempt up
 * to `RETRY_CEILING_MS`. This is the "no thundering herd" control for a café
 * whose five tills all come back online in the same second.
 *
 * A server-supplied `retryAfterMs` (already clamped to `RETRY_CEILING_MS` by
 * `parseRetryAfterMs`) is a FLOOR, not a replacement: the jittered amount is
 * added ON TOP of it and must never shorten the wait below what the server
 * asked for.
 */
export function computeRetryDelayMs(attempt: number, retryAfterMs?: number): number {
  const RETRY_BASE_MS = 30_000; // 30s
  const cap = Math.min(RETRY_BASE_MS * 2 ** Math.max(attempt, 0), RETRY_CEILING_MS);
  const jitter = Math.random() * cap;
  if (retryAfterMs === undefined) return jitter;
  const floor = Math.min(Math.max(retryAfterMs, 0), RETRY_CEILING_MS);
  return floor + jitter;
}

/* ─────────────────────────────── queue ────────────────────────────────── */

/**
 * A phone crashing while off wifi is the likeliest combination there is: the
 * owner opens the app on mobile data in a basement, it fails in ways it never
 * does on the office network, and that crash is exactly the signal we most
 * want. Without a queue we would systematically lose the reports that matter
 * most and keep only the boring online ones.
 *
 * On React Native this queue is OPT-IN (`createDurableCrashQueue`) because the
 * platform has no synchronous store — see `CrashReporterOptions.storage`.
 */
export const CRASH_QUEUE_KEY = 'crash_queue_v1';
export const CRASH_QUEUE_MAX_ENTRIES = 20;

/** The slice of `Storage` used here — injectable for tests. */
export interface CrashQueueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function readCrashQueue(storage: CrashQueueStorage): CrashReport[] {
  try {
    const raw = storage.getItem(CRASH_QUEUE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is CrashReport =>
        typeof entry === 'object' && entry !== null && 'fingerprint' in entry
    );
  } catch {
    // Corrupt queue must never take the app down on boot.
    return [];
  }
}

/**
 * The dedupe key the QUEUE collapses on. Must match the server's B0 dedupe
 * key exactly — `(app, appVersion, fingerprint)`, not `fingerprint` alone —
 * or a v1 report already sitting in the queue silently discards a v2 report
 * for the same crash, and a regression reintroduced in a later release never
 * reaches the server as the new incident it actually is (docs/crash-reporting.md).
 */
export function crashQueueKey(
  report: Pick<CrashReport, 'app' | 'appVersion' | 'fingerprint'>
): string {
  return `${report.app} ${report.appVersion} ${report.fingerprint}`;
}

export function writeCrashQueue(storage: CrashQueueStorage, reports: CrashReport[]): void {
  try {
    // Drop OLDEST on overflow: a crash loop would otherwise fill the queue with
    // 20 copies of the same late report and evict the first, most diagnostic one.
    storage.setItem(CRASH_QUEUE_KEY, JSON.stringify(reports.slice(-CRASH_QUEUE_MAX_ENTRIES)));
  } catch {
    // Quota exceeded / private mode. Losing a crash report is strictly better
    // than throwing inside an error handler.
  }
}

/* ──────────────────────────── the reporter ─────────────────────────────── */

export interface CrashReporterOptions {
  app: string;
  appVersion: string;
  /** Absent (the default) ⇒ noopTransport ⇒ nothing is sent anywhere. */
  endpoint?: string;
  transport?: CrashTransport;
  /**
   * Persistent queue. Defaults to `null` (no queue) — React Native has no
   * synchronous key/value store, and the only durable option available here
   * (`utils/durableStore.ts`, expo-file-system backed) is async. Pass
   * `createDurableCrashQueue()` to opt in; see its doc comment.
   */
  storage?: CrashQueueStorage | null;
  now?: () => Date;
  /** Current navigation route, e.g. `/reports/:id`. Redacted before sending. */
  currentRoute?: () => string;
  /** Coarse platform string, e.g. `owner-mobile/android`. Not an identifier. */
  platformTag?: string;
  /** Connectivity at throw time, if the app tracks it. */
  isOnline?: () => boolean;
}

/**
 * Which path produced a report — the React error boundary
 * (`ErrorBoundary.componentDidCatch`) or a global handler chained onto RN's
 * `ErrorUtils` (installed by `installGlobalCrashHandlers` below). PLAN.md R4
 * point 7: the boundary is authoritative for anything it catches, and a
 * global-sourced report is suppressed for a short window after a boundary
 * report with the same composite `(app, appVersion, fingerprint)` key, so one
 * crash surfacing through both paths is a single report.
 */
export type CrashReportSource = 'boundary' | 'global';

export interface CrashReportCallOptions {
  source?: CrashReportSource;
}

export interface CrashReporter {
  /** Never rejects. Safe to call from componentDidCatch. */
  report(
    error: unknown,
    componentStack?: string,
    callOptions?: CrashReportCallOptions
  ): Promise<void>;
  /** Attempts to drain queued reports. Call on load and on `online`. */
  flush(): Promise<void>;
  readonly enabled: boolean;
}

export function createCrashReporter(options: CrashReporterOptions): CrashReporter {
  const transport =
    options.transport ?? (options.endpoint ? httpTransport(options.endpoint) : noopTransport);
  const enabled = Boolean(options.transport || options.endpoint);
  const storage = options.storage ?? null;

  // ─── Timer ownership (PLAN.md R4 point 3) ──────────────────────────────
  // ONE scheduled drain, owned by the reporter, cancelled and rescheduled —
  // never stacked — in addition to the caller's existing startup/`online`
  // triggers (components/ErrorBoundary.tsx). Without this, a 429 with a
  // Retry-After hint has nothing to schedule against until the next
  // connectivity change, which may be a long time coming on an already-online
  // connection that is merely rate-limited.
  let scheduledDrain: ReturnType<typeof setTimeout> | undefined;
  // One drain in flight at a time: a second `flush()` while one is running is
  // a no-op, not a queued call.
  let draining = false;
  // Shared between `report()` and `flush()` so a burst of individual reports
  // and a scheduled drain back off together rather than resetting each other.
  let attempt = 0;

  // ─── Double-capture & flood guards (PLAN.md C2 / R4 point 7) ───────────
  // Keyed the same way the offline queue and the server both dedupe:
  // `(app, appVersion, fingerprint)`.
  //
  // `lastBoundaryReportAt` remembers when the React boundary last reported a
  // given key, so a global handler (RN `ErrorUtils`) that observes the SAME
  // crash is suppressed instead of filed twice — the boundary is
  // authoritative.
  const lastBoundaryReportAt = new Map<string, number>();
  const DOUBLE_CAPTURE_WINDOW_MS = 5_000;
  // `lastSendAttemptAt` + `inFlightSendKeys` guard against a runaway handler
  // posting the same crash over and over. The offline queue already dedupes
  // FAILED sends by this key — this is the guard the failed-delivery queue
  // never provided for successful/in-flight sends.
  const lastSendAttemptAt = new Map<string, number>();
  const inFlightSendKeys = new Set<string>();
  const SEND_COOLDOWN_MS = 3_000;

  function cancelScheduledDrain(): void {
    if (scheduledDrain !== undefined) {
      clearTimeout(scheduledDrain);
      scheduledDrain = undefined;
    }
  }

  function scheduleDrain(delayMs: number): void {
    cancelScheduledDrain();
    scheduledDrain = setTimeout(() => {
      scheduledDrain = undefined;
      void reporter.flush();
    }, delayMs);
  }

  function enqueue(report: CrashReport): void {
    if (!storage) return;
    const queue = readCrashQueue(storage);
    // Collapse a crash loop, keyed the same way the server dedupes it.
    if (queue.some((q) => crashQueueKey(q) === crashQueueKey(report))) return;
    writeCrashQueue(storage, [...queue, report]);
  }

  async function send(report: CrashReport): Promise<CrashTransportResult> {
    try {
      return await transport(report);
    } catch {
      return RETRY;
    }
  }

  const reporter: CrashReporter = {
    enabled,

    async report(error, componentStack, callOptions) {
      const source: CrashReportSource = callOptions?.source ?? 'boundary';
      try {
        const report = buildCrashReport({
          app: options.app,
          appVersion: options.appVersion,
          error,
          componentStack,
          now: options.now,
          // React Native has no `location`. The caller passes the current
          // navigation route (see components/ErrorBoundary.tsx); it still goes
          // through `redactRoute`, because owner-mobile's routes are reachable
          // by deep link and deep-link params were previously found being
          // logged verbatim. `/report/<uuid>?token=…` must not survive here.
          url: options.currentRoute?.() ?? '/',
          userAgent: options.platformTag,
          online: options.isOnline?.(),
        });

        const key = crashQueueKey(report);
        const nowMs = (options.now?.() ?? new Date()).getTime();

        if (source === 'boundary') {
          lastBoundaryReportAt.set(key, nowMs);
        } else {
          const boundaryAt = lastBoundaryReportAt.get(key);
          if (boundaryAt !== undefined && nowMs - boundaryAt < DOUBLE_CAPTURE_WINDOW_MS) {
            return; // already reported via the authoritative boundary path
          }
        }

        // Flood guard: skip a repeat send of the SAME key shortly after the
        // last attempt settled. The cooldown is deliberately checked only for
        // `source === 'global'` — a boundary report must never be silently
        // dropped in favour of an already-sent global one for the same key
        // (that would invert PLAN.md R4 point 7: the boundary is
        // authoritative). The double-capture window above already governs
        // cross-source suppression in the boundary-first direction; this
        // cooldown's job is only to stop a runaway handler re-posting the
        // SAME source repeatedly.
        if (inFlightSendKeys.has(key)) return;
        const lastAttempt = lastSendAttemptAt.get(key);
        if (
          source === 'global' &&
          lastAttempt !== undefined &&
          nowMs - lastAttempt < SEND_COOLDOWN_MS
        ) {
          return;
        }

        if (!enabled) return;

        lastSendAttemptAt.set(key, nowMs);
        inFlightSendKeys.add(key);
        try {
          const result = await send(report);
          if (result.outcome === 'retry') {
            enqueue(report);
            // A fresh crash that came back transient outside a drain (e.g.
            // connectivity is fine but the server just said 429) still needs
            // something to retry against — reschedule the one owned timer.
            scheduleDrain(computeRetryDelayMs(attempt, result.retryAfterMs));
            attempt += 1;
          }
        } finally {
          inFlightSendKeys.delete(key);
        }
      } catch {
        // A reporter that throws turns a recoverable render error into a hard
        // crash of the error boundary itself. Never. Also covers a failure
        // while building/sending/logging the report — it must never trigger
        // another report (recursion protection, PLAN.md C2).
      }
    },

    async flush() {
      if (!enabled || !storage) return;
      if (draining) return; // one drain in flight; a second call is a no-op
      draining = true;
      try {
        const queue = readCrashQueue(storage);
        if (queue.length === 0) {
          cancelScheduledDrain();
          attempt = 0;
          return;
        }
        const unsent: CrashReport[] = [];
        let retryAfterMs: number | undefined;
        let sawRetry = false;
        for (const report of queue) {
          if (sawRetry) {
            // Already hit a retry-worthy response this batch (429, 5xx, or a
            // network error) — stop firing the rest of the queue at a server
            // that just said "slow down". Thundering-herd protection: a
            // jittered backoff on the whole drain, not a tight retry loop
            // that fires all 20.
            unsent.push(report);
            continue;
          }
          const result = await send(report);
          if (result.outcome === 'settled') continue;
          sawRetry = true;
          retryAfterMs = result.retryAfterMs;
          unsent.push(report);
        }
        if (unsent.length === 0) {
          storage.removeItem(CRASH_QUEUE_KEY);
          cancelScheduledDrain();
          attempt = 0;
        } else {
          writeCrashQueue(storage, unsent);
          scheduleDrain(computeRetryDelayMs(attempt, retryAfterMs));
          attempt += 1;
        }
      } catch {
        // ignore
      } finally {
        draining = false;
      }
    },
  };

  return reporter;
}

/**
 * Durable queue for React Native, layered over the app's existing
 * `utils/durableStore.ts` (expo-file-system, app-private, survives restarts).
 *
 * The reporter's queue interface is synchronous because on the web it is
 * backed by `localStorage`; expo-file-system is async. This adapter bridges
 * the two the only honest way: an in-memory mirror that is the synchronous
 * read path, hydrated once from disk at startup and written through to disk
 * best-effort on every mutation. A write that loses the race to a process kill
 * loses one crash report, which is an acceptable trade for never blocking an
 * error handler on file I/O.
 *
 * `hydrate()` must be awaited before `flush()` for reports from a previous
 * process to be retried.
 */
export function createDurableCrashQueue(store: {
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<boolean>;
  remove(key: string): Promise<boolean>;
}): CrashQueueStorage & { hydrate(): Promise<void> } {
  let mirror: string | null = null;
  return {
    async hydrate() {
      try {
        mirror = await store.read(CRASH_QUEUE_KEY);
      } catch {
        mirror = null;
      }
    },
    getItem: () => mirror,
    setItem: (key, value) => {
      mirror = value;
      void store.write(key, value).catch(() => undefined);
    },
    removeItem: (key) => {
      mirror = null;
      void store.remove(key).catch(() => undefined);
    },
  };
}

/* ─────────────────── global handler (RN ErrorUtils) ────────────────────── */

/**
 * The shape of React Native's built-in `ErrorUtils` global (part of RN's
 * `InitializeCore`, present before any app JS runs — not Expo-specific, so
 * this works the same in an Expo managed dev client as it would in a bare RN
 * app). There is no npm package for it; it is simply a global RN sets up.
 * Accepting it as a parameter (defaulting to the real global) keeps this
 * testable without a full RN runtime — see the "node" vitest environment
 * this package's tests already run under.
 */
export interface RNErrorUtilsLike {
  getGlobalHandler?: () => ((error: Error, isFatal?: boolean) => void) | undefined;
  setGlobalHandler: (handler: (error: Error, isFatal?: boolean) => void) => void;
}

interface GlobalHandlerHost {
  __crashReporterGlobalHandlerInstalled__?: boolean;
  ErrorUtils?: RNErrorUtilsLike;
}

/**
 * Chains a global-crash handler onto RN's `ErrorUtils` (PLAN.md C2 / R4
 * point 7). `ErrorUtils.setGlobalHandler`/`getGlobalHandler` is RN's actual
 * supported mechanism for this — confirmed against this repo's installed
 * versions (`react-native ^0.74.5`, `expo ~51.0.0` in
 * apps/owner-mobile/package.json): it is a core RN global installed during
 * bootstrap, unrelated to Expo's managed/bare distinction, and is what
 * Sentry/Bugsnag-style RN SDKs use for the same purpose.
 *
 * Two behaviours PLAN.md calls out explicitly, both implemented here:
 *
 *   - CHAIN the previous handler, never replace it. RN installs its own
 *     default handler (the RedBox / native crash) before any app code runs,
 *     so `getGlobalHandler()` at install time returns that — or another
 *     library's handler if one installed first. Losing it would silently
 *     swallow RN's own crash UI.
 *   - PRESERVE fatal behaviour. Reporting a crash must never turn a fatal
 *     error into a non-fatal one (e.g. by catching it and returning
 *     normally) — the previous handler (or, if none existed, a rethrow) is
 *     always given the final say, with `isFatal` passed through unchanged.
 *
 * Also applies the same three PLAN.md C2 guards as the web handlers:
 * duplicate-install protection (flag lives on the global object, so RN Fast
 * Refresh re-evaluating this module does not attach a second handler),
 * recursion protection (`handling`, held for the whole async
 * report()-and-settle window, with the rejection explicitly swallowed rather
 * than left to become a second uncaught error `ErrorUtils` would hand back to
 * this very handler), and never assuming the thrown value is a well-formed
 * `Error`.
 *
 * Returns an uninstall function (restores the previous handler, clears the
 * guard) — used by tests; production code never calls it.
 */
export function installGlobalCrashHandlers(
  reporter: CrashReporter,
  errorUtils?: RNErrorUtilsLike
): () => void {
  const host = globalThis as unknown as GlobalHandlerHost;
  const utils = errorUtils ?? host.ErrorUtils;
  if (!utils || typeof utils.setGlobalHandler !== 'function') {
    return () => {}; // no RN ErrorUtils in this runtime (e.g. plain node/tests)
  }
  if (host.__crashReporterGlobalHandlerInstalled__) {
    return () => {}; // already installed — do not chain a second time
  }
  host.__crashReporterGlobalHandlerInstalled__ = true;

  const previousHandler = utils.getGlobalHandler?.();
  let handling = false;

  const combinedHandler = (error: Error, isFatal?: boolean): void => {
    if (!handling) {
      handling = true;
      try {
        const normalized = error instanceof Error ? error : new Error(String(error));
        // See installGlobalCrashHandlers' doc comment: `.catch()` is
        // load-bearing (a rejection here would otherwise become a NEW
        // uncaught error RN would hand right back to this handler), and
        // `handling` stays true until the call truly settles.
        void reporter
          .report(normalized, undefined, { source: 'global' })
          .catch(() => {
            // Swallowed deliberately — see above.
          })
          .finally(() => {
            handling = false;
          });
      } catch {
        handling = false;
      }
    }
    // ALWAYS chain — reporting must never swallow a fatal error into a
    // non-fatal one. If a previous handler existed (RN's default, or another
    // library's), defer to it with `isFatal` unchanged. If none existed at
    // all (defensive; RN always installs one before app code runs), rethrow
    // a fatal error rather than silently continuing.
    if (previousHandler) {
      previousHandler(error, isFatal);
    } else if (isFatal) {
      throw error;
    }
  };

  utils.setGlobalHandler(combinedHandler);

  return () => {
    if (previousHandler) utils.setGlobalHandler(previousHandler);
    host.__crashReporterGlobalHandlerInstalled__ = false;
  };
}
