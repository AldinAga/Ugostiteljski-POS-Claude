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

  const report: CrashReport = {
    schemaVersion: CRASH_REPORT_SCHEMA_VERSION,
    app: input.app,
    appVersion: input.appVersion,
    occurredAt: (input.now?.() ?? new Date()).toISOString(),
    error: { name: err.name || 'Error', message, ...(stack ? { stack } : {}) },
    context: {
      route,
      ...(input.userAgent ? { userAgent: cap(redactText(input.userAgent), 256) } : {}),
      ...(input.viewport ? { viewport: input.viewport } : {}),
      ...(input.online === undefined ? {} : { online: input.online }),
    },
    fingerprint: crashFingerprint(input.app, err.name || 'Error', message, route, err.stack),
  };

  if (input.componentStack) {
    report.componentStack = cap(redactText(input.componentStack), MAX_COMPONENT_STACK_CHARS);
  }

  return report;
}

/* ───────────────────────────── transports ─────────────────────────────── */

/**
 * `true`  → the report is settled; drop it.
 * `false` → transient failure; the reporter may queue it for a later attempt.
 */
export type CrashTransport = (report: CrashReport) => Promise<boolean>;

/** Default. Reports nothing, fails never, queues nothing. */
export const noopTransport: CrashTransport = async () => true;

export interface HttpTransportOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Posts one report to the documented cloud-api route.
 *
 * Behaviour is chosen for the two failure modes that will actually happen:
 *
 *   • 404 / any 4xx — the route is not implemented yet (today's reality), or
 *     the payload was rejected. Returns TRUE: settled, drop it. Retrying a
 *     permanent rejection forever would grow the queue without bound and
 *     hammer the API on every reconnect.
 *   • network error / timeout / 5xx — the café's uplink is down or the API is
 *     sick. Returns FALSE so the report is queued and retried later. This is
 *     the case the queue exists for.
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
    if (!doFetch) return false;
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
      if (response.status >= 400 && response.status < 500) return true; // permanent
      return response.ok;
    } catch {
      return false; // transient — queue it
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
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

export interface CrashReporter {
  /** Never rejects. Safe to call from componentDidCatch. */
  report(error: unknown, componentStack?: string): Promise<void>;
  /** Attempts to drain queued reports. Call on load and on `online`. */
  flush(): Promise<void>;
  readonly enabled: boolean;
}

export function createCrashReporter(options: CrashReporterOptions): CrashReporter {
  const transport =
    options.transport ?? (options.endpoint ? httpTransport(options.endpoint) : noopTransport);
  const enabled = Boolean(options.transport || options.endpoint);
  const storage = options.storage ?? null;

  function enqueue(report: CrashReport): void {
    if (!storage) return;
    const queue = readCrashQueue(storage);
    // Collapse a crash loop: same fingerprint queued twice is one incident.
    if (queue.some((q) => q.fingerprint === report.fingerprint)) return;
    writeCrashQueue(storage, [...queue, report]);
  }

  async function send(report: CrashReport): Promise<boolean> {
    try {
      return await transport(report);
    } catch {
      return false;
    }
  }

  return {
    enabled,

    async report(error, componentStack) {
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

        if (!enabled) return;
        if (!(await send(report))) enqueue(report);
      } catch {
        // A reporter that throws turns a recoverable render error into a hard
        // crash of the error boundary itself. Never.
      }
    },

    async flush() {
      if (!enabled || !storage) return;
      try {
        const queue = readCrashQueue(storage);
        if (queue.length === 0) return;
        const unsent: CrashReport[] = [];
        for (const report of queue) {
          if (!(await send(report))) unsent.push(report);
        }
        if (unsent.length === 0) storage.removeItem(CRASH_QUEUE_KEY);
        else writeCrashQueue(storage, unsent);
      } catch {
        // ignore
      }
    },
  };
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
