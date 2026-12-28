import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { DEFAULT_HARD_LOCK_ACTIONS, type Config } from '../config/index.js';
import type { Logger } from '../core/logger.js';
import type { LicenceSnapshot } from '../licensing/licence-manager.js';
import { judgeKdsLicence } from './kds/kds-licence-gate.js';
import { plainExpiryField } from './lock-body.js';

export interface HardLockConfig {
  allowlistedActions: string[];
}

export interface HardLockState {
  isLocked: boolean;
  /** Serbian, shown on the till as is. */
  reason: string;
  reasonCode?: string;
  /**
   * A LOWER BOUND on when the current lock began, as an ISO string with T and Z
   * ("2026-12-01T10:00:00.000Z"); absent while unlocked. It is the last moment the till was
   * known to be unlocked, floored to the second, or an earlier plain licence expiry.
   *
   * Contract for consumers:
   *  - The real lock began at or after it, by at most one 30 s evaluation period plus any time the
   *    gateway was down. Treat a bill as "opened before the lock" only when its created_at, taken
   *    as the END of its second (+1 s), is before lockedAt; a bill created inside that window is
   *    refused while locked, which is the safe side.
   *  - ABSENT while locked means "unknown": refuse. Without a stored last-unlocked time (a fresh
   *    database) nothing can date the lock, and an invented time would let bills created during
   *    the lock pass as "opened before it".
   *  - Compare PARSED dates (Date.parse), never strings: local_orders.created_at is SQLite
   *    "YYYY-MM-DD HH:MM:SS" without a Z, and ' ' sorts before 'T'.
   *  - Known limit: lockedAt is dated by the trusted clock and created_at by the local SQLite
   *    clock, so after a wall-clock rollback created_at can lie earlier than the real time. The
   *    two are not reconciled here; the consumer decides how far to trust created_at.
   */
  lockedAt?: string;
  allowlistedActions: string[];
  licence?: LicenceSnapshot;
  clockTamperSuspected?: boolean;
  /**
   * True only for a plain term expiry (ENTITLEMENT_EXPIRED under an active, trial or past_due
   * subscription). A cancelled subscription also carries ENTITLEMENT_EXPIRED as its reasonCode, so
   * a consumer that keeps something open after a REAL expiry must read this, not the code. Absent
   * means false: consumers fail closed.
   */
  plainExpiry?: boolean;
  /**
   * True when the reason shown is CLOCK_TAMPER_SUSPECTED but the licence underneath is blocked
   * (suspended, cancelled; a revoked installation keeps its own reason). The clock reason wins as
   * the reason, but a rolled-back clock must not open the reads of a blocked licence. Absent means
   * false; it is never set while unlocked.
   */
  underlyingBlocked?: boolean;
  /**
   * Serbian heads-up while the till is still unlocked and the licence is VALID but ends within
   * EXPIRY_WARNING_MS (7 days, so a renewal that is a few days late still lands before the
   * lock). `reason` stays 'OK' here: consumers compare it, and the warning is not a lock.
   * Absent otherwise; GRACE already says so in `reason`.
   */
  warning?: string;
  /** valid_until of the licence the warning is about (ISO), present with `warning`. */
  expiresAt?: string;
}

/** How long before valid_until the till starts saying the licence is about to end. */
export const EXPIRY_WARNING_MS = 7 * 24 * 60 * 60 * 1000;

/** What the hard lock reads: the licence, verified offline on every evaluation. */
export interface LicenceSource {
  evaluate(): LicenceSnapshot;
}

/** The rollback-resistant clock (licensing/trusted-clock.ts). */
export interface TrustedClockLike {
  /** max(local clock, trusted floor); lockedAt uses it so a set-back clock cannot date a lock early. */
  getTrustedNow?(): Date;
  isRollbackSuspected(): boolean;
  getLastTrustedTime(): string | null;
}

export interface HardLockDeps {
  licence: LicenceSource;
  clock: TrustedClockLike;
  /**
   * Where lockedAt survives a restart (local_config). Without it, or when it cannot be read or
   * written, lockedAt is left out of the state (the lock itself still holds): a consumer that
   * needs the time, such as a fiscal exemption for bills opened before the lock, must treat a
   * missing lockedAt as "refuse".
   */
  db?: Database.Database;
  /** Monotonic milliseconds (default performance.now); a test injects it. */
  monotonicMs?: () => number;
  /**
   * True when `orderId` is a bill of this tenant and location that has been paid in full (closed).
   * While locked, POST /print/jobs prints only such a bill's receipt; without this dependency
   * every print is refused (fail closed).
   */
  isPaidOrder?: (scope: { tenantId: string; locationId: string }, orderId: string) => boolean;
  /**
   * True when `printerId` is an active printer of this location. While locked a receipt may go
   * only to such a printer; without this dependency every print is refused (fail closed).
   */
  isLocationPrinter?: (scope: { locationId: string }, printerId: string) => boolean;
  /**
   * True when `orderId` is a bill of this tenant and location that is still open. While locked,
   * POST /print/jobs also lets the cashier print the pre-bill (documentType 'prebill') of such a
   * bill: the guest asks for it before paying, and it is no fiscal document. Without this
   * dependency every pre-bill is refused (fail closed).
   */
  isOpenOrder?: (scope: { tenantId: string; locationId: string }, orderId: string) => boolean;
}

/** Largest base64 payload POST /print/jobs accepts while locked (a receipt, not a document). */
export const LOCKED_PRINT_PAYLOAD_MAX = 64 * 1024;

/**
 * A pre-bill is a few lines of text, and under a lock it is the one print that needs no paid bill,
 * so it is bounded harder: a smaller payload, and a few per bill per minute (a guest asks once or
 * twice, a loop does not). The till names it "<orderId>:pb:<base-36 time>" (print.ts).
 */
export const LOCKED_PREBILL_PAYLOAD_MAX = 16 * 1024;
export const LOCKED_PREBILL_MAX_PER_MINUTE = 5;
const PREBILL_WINDOW_MS = 60_000;
const PREBILL_TRACKED_BILLS_MAX = 500;
const PREBILL_DOCUMENT_ID = /^(.+):pb:[0-9a-z]+$/;

/** The isLocationPrinter dependency over the printers table; no location matches nothing. */
export function locationPrinterLookup(
  db: Database.Database
): NonNullable<HardLockDeps['isLocationPrinter']> {
  return (scope, printerId) =>
    scope.locationId !== '' &&
    db
      .prepare(`SELECT 1 FROM printers WHERE id = ? AND active = 1 AND location_id = ?`)
      .get(printerId, scope.locationId) !== undefined;
}

/**
 * The isPaidOrder dependency over local_orders: a bill of this tenant AND location that is
 * closed. A device with no location (empty string) matches nothing, so a gateway configured
 * without LOCATION_ID prints no receipt while locked rather than any location's.
 */
export function paidOrderLookup(db: Database.Database): NonNullable<HardLockDeps['isPaidOrder']> {
  return (scope, orderId) =>
    scope.tenantId !== '' &&
    scope.locationId !== '' &&
    db
      .prepare(
        `SELECT 1 FROM local_orders
          WHERE id = ? AND tenant_id = ? AND location_id = ? AND closed_at IS NOT NULL`
      )
      .get(orderId, scope.tenantId, scope.locationId) !== undefined;
}

/** The isOpenOrder dependency over local_orders: an unclosed bill of this tenant AND location. */
export function openOrderLookup(db: Database.Database): NonNullable<HardLockDeps['isOpenOrder']> {
  return (scope, orderId) =>
    scope.tenantId !== '' &&
    scope.locationId !== '' &&
    db
      .prepare(
        `SELECT 1 FROM local_orders
          WHERE id = ? AND tenant_id = ? AND location_id = ? AND closed_at IS NULL`
      )
      .get(orderId, scope.tenantId, scope.locationId) !== undefined;
}

const LOCK_TIME_FORMAT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const EARLIEST_PLAUSIBLE_LOCK_MS = Date.UTC(2020, 0, 1);
const LOCK_TIME_FUTURE_SLACK_MS = 60_000;

/** A strict ISO time (T and Z), real calendar date, from 2020 on, at most a minute ahead of now. */
function isPlausibleLockTime(value: string, now: Date): boolean {
  if (!LOCK_TIME_FORMAT.test(value)) return false;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return false;
  // 2026-02-31 must not slide into March and pass.
  if (new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)) return false;
  return ms >= EARLIEST_PLAUSIBLE_LOCK_MS && ms <= now.getTime() + LOCK_TIME_FUTURE_SLACK_MS;
}

/** The earlier of two ISO times; an absent one is ignored. */
function earliest(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Date.parse(b) < Date.parse(a) ? b : a;
}

/**
 * Subscription statuses under which an EXPIRED licence can only mean the term ran out. A list
 * of what qualifies, not of what is excluded: a status added later (or an absent one) locks at
 * a time the licence does not state, so it must not date the lock by graceUntil.
 */
const PLAIN_EXPIRY_STATUSES: readonly string[] = ['active', 'trial', 'past_due'];

/**
 * The instant a plain licence expiry locked the till (graceUntil), or undefined when the lock
 * has another cause (suspended, cancelled, anything not on the list above), or when the expiry
 * is still in the future and so cannot be the cause.
 */
function lockExpiryInstant(
  licence: LicenceSnapshot,
  reasonCode: string,
  now: Date
): string | undefined {
  if (reasonCode !== 'ENTITLEMENT_EXPIRED') return undefined;
  if (!PLAIN_EXPIRY_STATUSES.includes(licence.subscriptionStatus ?? '')) return undefined;
  const at = licence.graceUntil;
  if (typeof at !== 'string' || !LOCK_TIME_FORMAT.test(at)) return undefined;
  const ms = Date.parse(at);
  if (Number.isNaN(ms) || ms > now.getTime()) return undefined;
  const iso = new Date(ms).toISOString();
  return isPlausibleLockTime(iso, now) ? iso : undefined;
}

/** The local_config rows the hard lock owns; PUT /api/config/:key refuses to write them. */
export const HARD_LOCK_LOCKED_AT_KEY = 'hard_lock_locked_at';
export const HARD_LOCK_LAST_UNLOCKED_KEY = 'hard_lock_last_unlocked_at';
const LOCKED_AT_KEY = HARD_LOCK_LOCKED_AT_KEY;
const LAST_UNLOCKED_KEY = HARD_LOCK_LAST_UNLOCKED_KEY;
const UNLOCKED_WRITE_INTERVAL_MS = 30_000;
const CLOCK_JUMP_SLACK_MS = 60_000;
const LOCK_WARN_REPEAT_MS = 10 * 60_000;
export const LOCK_TICK_INTERVAL_MS = 30_000;

/**
 * Evaluates the lock now and then every LOCK_TICK_INTERVAL_MS, so a quiet till keeps
 * hard_lock_last_unlocked_at fresh. Returns the function that stops it (called at shutdown).
 */
export function startLockTimer(manager: Pick<HardLockManager, 'getHardLockState'>): () => void {
  const tick = () => void manager.getHardLockState().catch(() => undefined);
  tick();
  const timer = setInterval(tick, LOCK_TICK_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

export function isHardLockOwnedKey(key: string): boolean {
  return key === LOCKED_AT_KEY || key === LAST_UNLOCKED_KEY;
}

export const DEFAULT_ALLOWLIST = DEFAULT_HARD_LOCK_ACTIONS.split(',');

/**
 * The allow-list from ENTITLEMENT_HARD_LOCK_ACTIONS. Also the licence resolver's safe-mode set:
 * what must keep working when locked is a legal/operational list, the same either way.
 *
 * `kds_bump` (the kitchen finishing an item that already exists after a real expiry) is a
 * default like the others. An EXPLICIT list is the operator's decision and is never widened here:
 * one that leaves out kds_bump gives 423 on the kitchen's bump under a real expiry (the board is
 * read through its own licence gate and stays readable). That is deliberate and pinned by a test;
 * the operator who wants the kitchen to keep working lists kds_bump (see .env.example).
 */
export function hardLockAllowlist(config: Pick<Config, 'ENTITLEMENT_HARD_LOCK_ACTIONS'>): string[] {
  const list = (config.ENTITLEMENT_HARD_LOCK_ACTIONS ?? DEFAULT_ALLOWLIST.join(','))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : [...DEFAULT_ALLOWLIST];
}

/**
 * Exact method + pathname pairs that stay open while locked, because they are how a locked
 * gateway re-binds to Centralni admin (identity, licence, pairing, refresh) or reports health.
 * A new route under the same prefix is NOT exempt until it is listed here: in particular
 * DELETE/PATCH /api/pairing/devices/:id stay locked.
 * /api/cloud-link: linking is how a locked gateway gets an identity and a licence at all, so
 * locking it out would make the lock permanent (the route itself is admin-token only).
 */
const EXEMPT_ROUTES: ReadonlyArray<{ method: string; path: RegExp }> = [
  ...['/live', '/ready', '/health', '/build-info', '/metrics'].map((p) => ({
    method: '*',
    path: new RegExp(`^${p}$`),
  })),
  { method: 'POST', path: /^\/hard-lock\/refresh$/ },
  { method: 'POST', path: /^\/api\/hard-lock\/refresh$/ },
  { method: 'POST', path: /^\/api\/entitlement\/refresh$/ },
  { method: 'POST', path: /^\/api\/cloud-link$/ },
  { method: 'POST', path: /^\/api\/pairing\/adopt$/ },
  { method: 'POST', path: /^\/api\/pairing\/requests$/ },
  { method: 'POST', path: /^\/api\/pairing\/requests\/[^/]+\/approve-local$/ },
  // approve-local needs a manager's employee assertion, which the till gets from cloud-api here.
  // The route grants nothing by itself: cloud-api signs it only for an employee who has just
  // logged in, and the voids that also read it stay locked at the gateway.
  { method: 'POST', path: /^\/api\/backend\/auth\/gateway-assertion$/ },
  // A QR bill that already exists in the cloud (opened before the licence ran out; the cloud
  // refuses new ones afterwards) must still be taken over so it can be paid. Creating a new
  // order (POST /orders) and adding items stay locked.
  { method: 'POST', path: /^\/orders\/[^/]+\/adopt$/ },
];

function isExemptRoute(method: string, path: string | null): boolean {
  if (path === null) return false;
  return EXEMPT_ROUTES.some((r) => (r.method === '*' || r.method === method) && r.path.test(path));
}

/**
 * Routes that finish or print an ALREADY OPEN bill, which must keep working while locked.
 * Matched on method + clean pathname only. Creating an order, adding or voiding items,
 * voiding a payment and every other write are deliberately absent.
 *  - POST /orders/:id/payments           payment capture on the till (closes the bill when paid)
 *  - POST /print/jobs                    receipt printing; only the receipt of a paid bill of this
 *                                        till's location passes, see hardLockPreHandler (the body
 *                                        is not parsed in onRequest)
 *  - POST /api/backend/employees/verify-pin, /auth/login, /auth/logout   the cashier's PIN login
 *    and logout, without which a locked till cannot finish a bill after a restart
 * Reprints (/print/jobs/:id/reprint, /print/reprint) are NOT listed: what is reprinted is a stored
 * job whose type is unknown here, so they stay locked. The till never calls cloud-api's
 * POST /orders/:id/close (it pays through the gateway), so that route is not listed either.
 */
export const ALLOWLISTED_ROUTES: ReadonlyArray<{ method: string; path: RegExp; action: string }> = [
  { method: 'POST', path: /^\/orders\/[^/]+\/payments$/, action: 'close_order' },
  { method: 'POST', path: /^\/print\/jobs$/, action: 'print_receipt' },
  // A bill accepted before the lock still needs its fiscal receipt. The middleware cannot read the
  // body, so FiscalizationService.issue decides: only a Normal sale of an order that was paid and
  // created before lockedAt passes; everything else it refuses with 423. Without that check this
  // line would be a hole, so it must never be listed anywhere else than together with the service.
  { method: 'POST', path: /^\/fiscal\/invoices$/, action: 'close_order' },
  { method: 'POST', path: /^\/api\/backend\/employees\/verify-pin$/, action: 'login' },
  { method: 'POST', path: /^\/api\/backend\/auth\/login$/, action: 'login' },
  { method: 'POST', path: /^\/api\/backend\/auth\/logout$/, action: 'logout' },
  // The kitchen must be able to finish an item that already exists after a real expiry. This only
  // stops the lock from refusing the route: whether the item exists, which way it moves and which
  // lock reason is in force are decided by the handler (api/kds-local-routes.ts, which answers 402
  // for an unknown item and 423 for every lock that is not a plain expiry). It is listed nowhere else.
  { method: 'PATCH', path: /^\/api\/backend\/kds\/items\/[^/]+\/bump$/, action: 'kds_bump' },
];

/**
 * Owner's decision (2026-12-28): a restaurant whose licence has expired or been suspended may still
 * reverse (storno) a fiscal receipt it already issued. Only the door opens here: the route still
 * demands the cashier's employee assertion with pos.payments.refund and, above the location's
 * threshold, a supervisor's approval, and FiscalizationService.refund only builds a storno from a
 * stored, fiscalized original of this tenant and location. A new sale stays locked. Not listed:
 * revoked, cancelled, a missing or invalid licence, a suspected clock rollback (also when it hides
 * a suspension: the reason code is then CLOCK_TAMPER_SUSPECTED). It does not read expiry_mode,
 * like the other allow-list routes: safe_mode and hard_lock pass alike.
 */
const REFUND_ROUTE = /^\/fiscal\/invoices\/[^/]+\/refund$/;
// A storno above the location's threshold needs a supervisor's PIN, which the till sends to cloud-api
// through the gateway's /api/backend proxy; without this door that request would be 423 first.
const APPROVAL_ROUTE = /^\/api\/backend\/auth\/approval-assertion$/;
export function stornoPassesLock(
  state: Pick<HardLockState, 'isLocked' | 'reasonCode' | 'plainExpiry' | 'underlyingBlocked'>
): boolean {
  if (!state.isLocked || state.underlyingBlocked === true) return false;
  if (state.reasonCode === 'ENTITLEMENT_SUSPENDED') return true;
  return state.reasonCode === 'ENTITLEMENT_EXPIRED' && state.plainExpiry === true;
}

function allowlistedRouteAction(method: string, path: string | null): string | undefined {
  if (path === null) return undefined;
  return ALLOWLISTED_ROUTES.find((r) => r.method === method && r.path.test(path))?.action;
}

/**
 * A BLOCKED lock: suspended, revoked or cancelled. A plain term expiry is not (reads stay open),
 * and neither is a missing activation or a suspected clock rollback (not part of the owner's
 * decision; they keep today's behaviour). An ENTITLEMENT_EXPIRED the lock did not mark as a plain
 * expiry counts as blocked: cancelled carries that code, and an absent marker fails closed, as
 * judgeKdsLicence does.
 */
export function isBlockedLock(
  state: Pick<HardLockState, 'isLocked' | 'reasonCode' | 'plainExpiry' | 'underlyingBlocked'>
): boolean {
  if (!state.isLocked) return false;
  if (state.underlyingBlocked === true) return true;
  if (state.reasonCode === 'ENTITLEMENT_SUSPENDED' || state.reasonCode === 'INSTALLATION_REVOKED') {
    return true;
  }
  return state.reasonCode === 'ENTITLEMENT_EXPIRED' && state.plainExpiry !== true;
}

/**
 * The only GETs a BLOCKED gateway answers (exact anchored pathnames, never a prefix of an API):
 *  - view, pay and close an already open bill: the gateway's own bill, payment, fiscal and
 *    printer reads, and the three cloud reads behind them (cash session for a cash payment, the
 *    table's cloud bills so a QR bill can be adopted, who is logged in);
 *  - licence, lock state, pairing handshake and health (the same paths EXEMPT_ROUTES opens);
 *  - the till and kitchen bundles, the operator pages and the fonts: public files with no data,
 *    and without them the till could not even show why it is locked.
 * Everything else, including every route not listed here, is refused with 423 (fail closed).
 * Menu, floor plan, reports, history, the recent-receipts list, operator sync and config reads and
 * the kitchen board are deliberately absent.
 */
const BLOCKED_READ_ROUTES: ReadonlyArray<{
  path: RegExp;
  query?: (q: URLSearchParams) => boolean;
}> = [
  { path: /^\/orders\/open$/ },
  { path: /^\/orders\/[^/]+\/local$/ },
  { path: /^\/orders\/[^/]+\/payments$/ },
  { path: /^\/fiscal\/invoices\/[^/]+$/ },
  // Without orderId this is the recent-receipts list (history), which stays locked.
  { path: /^\/fiscal\/invoices$/, query: (q) => (q.get('orderId') ?? '') !== '' },
  { path: /^\/fiscal\/profiles$/ },
  { path: /^\/printers$/ },
  { path: /^\/print\/jobs\/[^/]+$/ },
  { path: /^\/api\/backend\/payments\/cash-sessions$/ },
  { path: /^\/api\/backend\/orders$/ },
  { path: /^\/api\/backend\/auth\/me$/ },
  // The floor plan, to reach the table of an open bill; the till resolves its location first.
  // Exact lists only: the per-id reads and the menu stay locked.
  { path: /^\/api\/backend\/tables$/ },
  { path: /^\/api\/backend\/areas$/ },
  { path: /^\/api\/backend\/locations$/ },
  { path: /^\/api\/backend\/licence\/status$/ },
  { path: /^\/hard-lock\/status$/ },
  { path: /^\/api\/hard-lock\/status$/ },
  { path: /^\/api\/entitlement\/status$/ },
  { path: /^\/api\/setup-status$/ },
  { path: /^\/api\/cloud-link$/ },
  { path: /^\/api\/device$/ },
  // Which device a legacy shared credential belongs to; the till asks before it can pay.
  { path: /^\/api\/pairing\/self$/ },
  { path: /^\/api\/pairing\/requests(\/[^/]+)?$/ },
  { path: /^\/(admin|admin\/app\.js|setup\.js|to-top\.js|nalepnica|nalepnica\.js)?$/ },
  { path: /^\/fonts\/[^/]+\.woff2$/ },
  { path: /^\/(kasa|kuhinja)(\/.*)?$/ },
];

/** The kitchen's cloud routes (board, expo, stations, items) and its socket. */
function isKdsPath(path: string | null): boolean {
  return path !== null && /^\/(api\/backend|ws)\/kds(-local)?(\/|$)/.test(path);
}

/** Under a suspension only (owner's storno decision): the receipt list without an orderId, and the queue. */
export function suspendedMayFindReceipt(
  url: string,
  state: Pick<HardLockState, 'isLocked' | 'reasonCode' | 'underlyingBlocked'>
): boolean {
  if (!state.isLocked || state.reasonCode !== 'ENTITLEMENT_SUSPENDED') return false;
  if (state.underlyingBlocked === true) return false;
  const path = cleanPathname(url);
  return path === '/fiscal/invoices' || path === '/fiscal/queue';
}

/** True when a BLOCKED gateway may still answer this GET/HEAD url (path and, where listed, query). */
export function isBlockedReadAllowed(url: string): boolean {
  const path = cleanPathname(url);
  if (path === null) return false;
  if (isExemptRoute('GET', path)) return true;
  const entry = BLOCKED_READ_ROUTES.find((r) => r.path.test(path));
  if (!entry) return false;
  if (!entry.query) return true;
  const queryAt = url.indexOf('?');
  return entry.query(new URLSearchParams(queryAt === -1 ? '' : url.slice(queryAt + 1)));
}

/**
 * The pathname of a request URL, or null when it is ambiguous. Fastify and an attacker can
 * read '/a/../pairing', '//pairing' or '/%70airing' differently, so anything with dot segments,
 * empty segments, backslashes, percent-escapes, ';' (path parameters) or '#' is treated as
 * "not a known path" (stays locked).
 */
export function cleanPathname(url: string): string | null {
  const path = url.split('?', 1)[0] ?? '';
  if (!path.startsWith('/') || /[\\%;#]|\/\/|\/\.{1,2}(?:\/|$)/.test(path)) return null;
  return path;
}

/**
 * Installs the hard lock on a gateway: the onRequest stage (route table) and the preHandler stage
 * (print body). main.ts and the tests call this one function, so a test that exercises it
 * exercises the wiring production uses.
 */
export function installHardLock(gateway: FastifyInstance, lock: HardLockManager): void {
  gateway.addHook('onRequest', async (request, reply) => {
    await lock.hardLockMiddleware(request as any, reply as any);
  });
  // The body is parsed only after onRequest, so what a locked gateway may print is decided here.
  gateway.addHook('preHandler', async (request, reply) => {
    await lock.hardLockPreHandler(request as any, reply as any);
  });
}

function formatDate(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleDateString('sr-Latn-RS', { timeZone: 'Europe/Belgrade' });
}

/**
 * Hard Lock Manager
 *
 * Offline-first hard lock driven by the Centralni admin licence (licensing/licence-manager.ts),
 * which is verified locally with @platform/licensing on every evaluation:
 * - not activated / no verifiable licence -> ENTITLEMENT_MISSING (…_OFFLINE when the parent is
 *   unreachable): lock business writes. Never "unlocked because I don't know".
 * - installation revoked in Centralni admin -> INSTALLATION_REVOKED
 * - clock set back behind trusted time -> CLOCK_TAMPER_SUSPECTED, until online re-verification
 * - licence EXPIRED -> ENTITLEMENT_EXPIRED (ENTITLEMENT_SUSPENDED for a suspended subscription)
 * - VALID or GRACE -> unlocked (grace is the parent's own promise to keep working)
 * The allow-list (closing a bill, printing the receipt, login, licence refresh, status, health)
 * keeps working in every locked state. Reads remain allowed too, except under a BLOCKED lock
 * (suspended, revoked, cancelled; isBlockedLock), where only BLOCKED_READ_ROUTES pass. The reason codes are the ones the
 * till already knows; INSTALLATION_REVOKED is the only new one.
 */
export class HardLockManager {
  private config: Config;
  private deps: HardLockDeps;
  private logger: Logger;
  private hardLockConfig: HardLockConfig;
  private lastCloudReachable = true;
  private lastCloudCheckAt = 0;
  private lastStateEvalAt = 0;
  private cloudCheckInterval = 60_000;
  private stateCacheTtl = 5_000;
  private cachedHardLockState: HardLockState | null = null;
  private lockedAt: string | undefined;
  /** The last unlocked moment this process computed, with the monotonic time it was computed at. */
  private unlockedMark: { ms: number; mono: number } | undefined;
  private lastUnlockedWriteMono: number | undefined;
  /** The previous evaluation was locked, so the next unlocked one writes at once. */
  private wasLocked = false;
  private warnedBadRow = false;
  private warnedAuditFailure = false;
  private lastWarnedReason: string | undefined;
  private lastWarnedMono: number | undefined;
  /** Pre-bill print times per bill, newest last, for the per-minute limit while locked. */
  private preBillStamps = new Map<string, number[]>();

  constructor(config: Config, deps: HardLockDeps, logger: Logger) {
    this.config = config;
    this.deps = deps;
    this.logger = logger;

    this.hardLockConfig = { allowlistedActions: hardLockAllowlist(config) };
  }

  async checkCloudReachable(): Promise<boolean> {
    if (!this.config.CLOUD_API_URL) {
      return false;
    }

    // cloud-api's real health routes (health.controller.ts): /health/live
    // and /health/ready, both under its global api/v1 prefix -- a bare
    // /health or /live 404s regardless of prefix, which is what this used
    // to request, so checkCloudReachable() could never actually return
    // true even when cloud-api was up.
    try {
      const response = await fetch(`${this.config.cloudApiBaseUrl}/health/live`, {
        method: 'GET',
        signal: AbortSignal.timeout(5000),
      });
      return response.ok;
    } catch {
      try {
        const response = await fetch(`${this.config.cloudApiBaseUrl}/health/ready`, {
          method: 'GET',
          signal: AbortSignal.timeout(3000),
        });
        return response.ok;
      } catch {
        return false;
      }
    }
  }

  private classify(
    licence: LicenceSnapshot,
    clockTamper: boolean
  ): {
    isLocked: boolean;
    reason: string;
    reasonCode: string;
  } {
    if (licence.revoked) {
      return {
        isLocked: true,
        reasonCode: 'INSTALLATION_REVOKED',
        reason:
          'Ova instalacija je opozvana u Centralnom adminu. Kasa može samo da zatvori ' +
          'otvorene račune i odštampa račun; obratite se podršci.',
      };
    }
    if (clockTamper) {
      return {
        isLocked: true,
        reasonCode: 'CLOCK_TAMPER_SUSPECTED',
        reason:
          'Sat gateway-a pokazuje vreme pre poslednjeg poznatog. Podesite tačno vreme. Ako je sat ' +
          'ranije bio pomeran unapred, kasa se otključava kad stvarno vreme stigne do tog trenutka ' +
          'ili kad preuzme novu licencu od Centralnog admina (za to kasa mora da ima internet ' +
          'vezu); inače se obratite podršci.',
      };
    }
    const offline = licence.centralAdminReachable === false;
    if (!licence.activated) {
      return {
        isLocked: true,
        reasonCode: offline ? 'ENTITLEMENT_MISSING_OFFLINE' : 'ENTITLEMENT_MISSING',
        reason: `Licenca nije aktivirana.${licence.activationError ? ` ${licence.activationError}` : ''}`,
      };
    }
    if (licence.state === 'INVALID' && licence.reason === 'root_keyset_invalid') {
      return {
        isLocked: true,
        reasonCode: 'ENTITLEMENT_MISSING',
        reason:
          'Pinovani skup ključeva (CENTRAL_ADMIN_ROOT_KEYSET) nije ispravan, pa se licenca ne može proveriti. ' +
          'Ispravite ga (izlaz GET /v1/keys) i pokrenite gateway ponovo.',
      };
    }
    if (licence.state === 'INVALID') {
      return {
        isLocked: true,
        reasonCode: offline ? 'ENTITLEMENT_MISSING_OFFLINE' : 'ENTITLEMENT_MISSING',
        reason: `Licenca nije važeća (${licence.reason ?? 'nepoznato'}); potrebna je provera sa Centralnim adminom.`,
      };
    }
    if (licence.state === 'EXPIRED') {
      if (licence.subscriptionStatus === 'suspended') {
        return {
          isLocked: true,
          reasonCode: 'ENTITLEMENT_SUSPENDED',
          reason: 'Pretplata je suspendovana.',
        };
      }
      return {
        isLocked: true,
        reasonCode: 'ENTITLEMENT_EXPIRED',
        reason:
          licence.subscriptionStatus === 'cancelled'
            ? 'Pretplata je otkazana.'
            : 'Licenca je istekla. Obnovite pretplatu u Centralnom adminu.',
      };
    }
    if (licence.state === 'GRACE') {
      return {
        isLocked: false,
        reasonCode: 'OK',
        reason: `Licenca je istekla ${formatDate(licence.validUntil)}; rad je dozvoljen do ${formatDate(licence.graceUntil)}.`,
      };
    }
    if (licence.state === 'VALID') {
      return { isLocked: false, reasonCode: 'OK', reason: 'OK' };
    }
    // Unlock is an allow-list of two explicit states; a state this code does not know locks.
    return {
      isLocked: true,
      reasonCode: 'ENTITLEMENT_MISSING',
      reason: 'Stanje licence nije prepoznato; potrebna je provera sa Centralnim adminom.',
    };
  }

  /**
   * lockedAt is a LOWER BOUND that errs towards refusing: the last moment the till was KNOWN to
   * be unlocked. Nothing is guessed from when somebody happened to ask, because evaluation only
   * happens on demand and a guess dated by the first evaluation after a quiet spell is too late:
   * a bill adopted at 10:30 would pass as "opened before a lock that began at 10:00".
   *
   * So while unlocked, every evaluation (the timer in main.ts runs one every 30 s) stores
   * hard_lock_last_unlocked_at, floored to the second. When a lock is seen, lockedAt is that
   * value, claimed once in hard_lock_locked_at (INSERT ... DO NOTHING, then read back, so a
   * second process that stored first keeps its time) and deleted on unlock. The real lock began
   * at or after it, by at most one timer period plus any time the gateway was down; a bill
   * created in that window is refused while locked, which is the safe side.
   *
   * With a plain, already-passed licence expiry the earlier of the two is used. Without a
   * readable last-unlocked time (a fresh database, an unreadable row) lockedAt is absent and
   * consumers refuse. A stored value is trusted only as a strict ISO time from 2020 on, at most
   * a minute ahead of the trusted clock; otherwise it is reported once and treated as unknown.
   * A row older than the last unlocked time belongs to a lock whose delete failed and is removed.
   */
  private trackLockedAt(
    isLocked: boolean,
    licence: LicenceSnapshot,
    reasonCode: string
  ): string | undefined {
    const now = this.deps.clock.getTrustedNow?.() ?? new Date();
    const mono = (this.deps.monotonicMs ?? (() => performance.now()))();
    const db = this.deps.db;
    if (!isLocked) this.lockedAt = undefined;
    if (!db) {
      this.wasLocked = isLocked;
      return undefined;
    }
    const read = (key: string) =>
      (
        db.prepare(`SELECT value FROM local_config WHERE key = ?`).get(key) as
          { value: string } | undefined
      )?.value;
    const usable = (key: string, value: string | undefined): string | undefined => {
      if (value === undefined) return undefined;
      if (isPlausibleLockTime(value, now)) return value;
      if (!this.warnedBadRow) {
        this.warnedBadRow = true;
        this.logger.warn({ key, value }, `${key} is not a usable time; treating it as unknown`);
      }
      return undefined;
    };
    try {
      if (!isLocked) {
        this.warnedBadRow = false;
        this.markUnlocked(db, now, mono);
        this.wasLocked = false;
        if (read(LOCKED_AT_KEY) !== undefined) {
          db.prepare(`DELETE FROM local_config WHERE key = ?`).run(LOCKED_AT_KEY);
        }
        return undefined;
      }
      this.wasLocked = true;

      const lastUnlocked = usable(LAST_UNLOCKED_KEY, read(LAST_UNLOCKED_KEY));
      const known = earliest(lastUnlocked, lockExpiryInstant(licence, reasonCode, now));
      let stored = read(LOCKED_AT_KEY);
      // A row older than the last time the till was unlocked belongs to an earlier lock whose
      // delete failed: it must not date this one.
      if (
        stored !== undefined &&
        lastUnlocked !== undefined &&
        isPlausibleLockTime(stored, now) &&
        Date.parse(stored) < Date.parse(lastUnlocked)
      ) {
        db.prepare(`DELETE FROM local_config WHERE key = ?`).run(LOCKED_AT_KEY);
        stored = undefined;
      }
      if (stored === undefined && known !== undefined) {
        db.prepare(
          `INSERT INTO local_config (key, value, updated_at) VALUES (?, ?, datetime('now'))
           ON CONFLICT(key) DO NOTHING`
        ).run(LOCKED_AT_KEY, known);
        stored = read(LOCKED_AT_KEY);
      }
      const trusted = usable(LOCKED_AT_KEY, stored);
      // Never later than what this gateway itself knows about the lock.
      this.lockedAt = trusted === undefined ? undefined : earliest(trusted, known);
    } catch (err) {
      this.lockedAt = undefined;
      this.logger.warn({ err }, 'Could not read or persist hard lock lockedAt');
    }
    return isLocked ? this.lockedAt : undefined;
  }

  /**
   * Records that the till was unlocked at this moment (floored to the second, so it is never
   * later than the real moment). The value cannot run ahead of this process's own monotonic
   * time by more than a minute, so a clock set forward does not push it into the future.
   *
   * The (wall, monotonic) anchor moves only while the wall clock is within that bound. A clock
   * set days ahead therefore leaves the anchor where it was and the value stays one minute
   * ahead of it however many ticks pass: re-anchoring on the capped value would hand out
   * another minute on every tick. A monotonic clock that lags the wall clock (sleep) keeps the
   * value older, which is the safe side. Written at most every 30 s, and at once after a lock
   * or at start.
   */
  private markUnlocked(db: Database.Database, now: Date, mono: number): void {
    let ms = now.getTime();
    if (this.unlockedMark) {
      const bound = this.unlockedMark.ms + (mono - this.unlockedMark.mono) + CLOCK_JUMP_SLACK_MS;
      if (ms <= bound) this.unlockedMark = { ms, mono };
      else ms = bound;
    } else {
      this.unlockedMark = { ms, mono };
    }
    const due =
      this.lastUnlockedWriteMono === undefined ||
      this.wasLocked ||
      mono - this.lastUnlockedWriteMono >= UNLOCKED_WRITE_INTERVAL_MS;
    if (!due) return;
    const value = new Date(Math.floor(ms / 1000) * 1000).toISOString();
    db.prepare(
      `INSERT INTO local_config (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
    ).run(LAST_UNLOCKED_KEY, value);
    this.lastUnlockedWriteMono = mono;
  }

  /**
   * What the lock would be without the clock reason: classify() puts a suspected rollback before
   * the licence verdict, so a suspended or cancelled licence under a rolled-back clock shows only
   * CLOCK_TAMPER_SUSPECTED. Its reads must stay locked, so the verdict underneath is asked again.
   * A licence the SDK itself could not verify (INVALID, including its own clock_rollback) has no
   * subscription status to read and counts as not blocked, as a clean clock tamper always did.
   */
  private blockedUnderClock(licence: LicenceSnapshot): boolean {
    const base = this.classify(licence, false);
    if (
      isBlockedLock({
        ...base,
        plainExpiry:
          base.reasonCode === 'ENTITLEMENT_EXPIRED' &&
          PLAIN_EXPIRY_STATUSES.includes(licence.subscriptionStatus ?? ''),
      })
    ) {
      return true;
    }
    // The SDK refused the licence because the clock was set back (INVALID/clock_rollback, more than
    // ~10 minutes) and dropped its status. The last signed status of the stored licence still says
    // whether it was suspended or cancelled; only that signed evidence locks. Anything else
    // (active, a plain expiry, unknown, nothing stored) stays as it was: not blocked.
    return (
      licence.state === 'INVALID' &&
      licence.reason === 'clock_rollback' &&
      (licence.lastSignedSubscriptionStatus === 'suspended' ||
        licence.lastSignedSubscriptionStatus === 'cancelled')
    );
  }

  async getHardLockState(): Promise<HardLockState> {
    const now = Date.now();

    // An age below zero means the clock went back since the last evaluation: that verdict is not
    // "fresh", it is from a future the clock has not reached, so it is evaluated again (a set-back
    // clock would otherwise freeze the old verdict for as long as the step was).
    const cacheAge = now - this.lastStateEvalAt;
    if (this.cachedHardLockState && cacheAge >= 0 && cacheAge < this.stateCacheTtl) {
      return this.cachedHardLockState;
    }

    this.lastStateEvalAt = now;

    // The lock decision is local (licence verified offline) and never reads lastCloudReachable,
    // so the probe must not sit in front of it: a cloud that accepts the connection and never
    // answers would hold every till write for up to 8 s (5 s + 3 s timeouts) once a minute.
    // Setting the timestamp first makes this single-flight; the probe only feeds getStatus().
    if (now - this.lastCloudCheckAt > this.cloudCheckInterval) {
      this.lastCloudCheckAt = now;
      void this.checkCloudReachable().then(
        (reachable) => {
          this.lastCloudReachable = reachable;
        },
        () => {
          this.lastCloudReachable = false;
        }
      );
    }

    const licence = this.deps.licence.evaluate();
    // Two independent rollback signals: the SDK's (against Centralni admin's server time and
    // the licence's issued_at, 10 min tolerance) and the trusted clock's (which also carries
    // cloud-api's employee assertion times, 1 h slack).
    const clockTamper =
      (licence.state === 'INVALID' && licence.reason === 'clock_rollback') ||
      this.deps.clock.isRollbackSuspected();
    const { isLocked, reason, reasonCode } = this.classify(licence, clockTamper);
    const lockedAt = this.trackLockedAt(isLocked, licence, reasonCode);
    const warnAt = licence.validUntil ? Date.parse(licence.validUntil) : NaN;
    const nowMs = (this.deps.clock.getTrustedNow?.() ?? new Date()).getTime();
    const expiringSoon =
      !isLocked &&
      licence.state === 'VALID' &&
      Number.isFinite(warnAt) &&
      warnAt - nowMs <= EXPIRY_WARNING_MS;

    this.cachedHardLockState = {
      isLocked,
      reason,
      reasonCode,
      ...(lockedAt ? { lockedAt } : {}),
      allowlistedActions: this.hardLockConfig.allowlistedActions,
      licence,
      clockTamperSuspected: clockTamper,
      ...(expiringSoon
        ? {
            warning: `Licenca ističe ${formatDate(licence.validUntil)}; obnovite pretplatu u Centralnom adminu.`,
            expiresAt: licence.validUntil!,
          }
        : {}),
      plainExpiry:
        isLocked &&
        reasonCode === 'ENTITLEMENT_EXPIRED' &&
        PLAIN_EXPIRY_STATUSES.includes(licence.subscriptionStatus ?? ''),
      ...(isLocked && reasonCode === 'CLOCK_TAMPER_SUSPECTED' && this.blockedUnderClock(licence)
        ? { underlyingBlocked: true }
        : {}),
    };

    // The 30 s timer evaluates continuously, so log a lock when it appears, when its reason
    // changes, and as a reminder every 10 minutes, not on every evaluation.
    if (!isLocked) {
      this.lastWarnedReason = undefined;
    } else {
      const mono = (this.deps.monotonicMs ?? (() => performance.now()))();
      if (
        this.lastWarnedReason !== reasonCode ||
        this.lastWarnedMono === undefined ||
        mono - this.lastWarnedMono >= LOCK_WARN_REPEAT_MS
      ) {
        this.lastWarnedReason = reasonCode;
        this.lastWarnedMono = mono;
        this.logger.warn({ reasonCode, licenceReason: licence.reason }, 'Hard lock active');
      }
    }

    return this.cachedHardLockState;
  }

  isActionAllowed(action: string): boolean {
    const normalized = action.toLowerCase().replace(/-/g, '_');
    return this.hardLockConfig.allowlistedActions.some(
      (a) => a.toLowerCase().replace(/-/g, '_') === normalized
    );
  }

  /**
   * One structured info line (the gateway's `audit:` convention) for every allowlisted request
   * that gets through a lock. Only the table's action, the method, the clean pathname (no query),
   * the lock reason, the device id and the time: never a body, header, token or assertion.
   * Synchronous and never throws: a failed write is warned about once and the request still passes.
   */
  private auditAllowlistPass(
    deviceId: string | undefined,
    method: string,
    path: string | null,
    action: string,
    state: HardLockState
  ): void {
    try {
      const at = (this.deps.clock?.getTrustedNow?.() ?? new Date()).toISOString();
      this.logger.info(
        {
          audit: 'hard_lock_allowlist_pass',
          at,
          action,
          method,
          path,
          reasonCode: state.reasonCode,
          locked: state.isLocked,
          ...(deviceId ? { deviceId } : {}),
        },
        'hard_lock_allowlist_pass'
      );
    } catch (err) {
      if (!this.warnedAuditFailure) {
        this.warnedAuditFailure = true;
        try {
          this.logger.warn({ err }, 'Could not record a hard lock allowlist pass');
        } catch {
          /* the audit must never block the request */
        }
      }
    }
  }

  async hardLockMiddleware(
    request: {
      method?: string;
      url?: string;
      headers?: Record<string, unknown>;
      body?: { action?: string };
      routeOptions?: { url?: string };
      device?: { id?: string };
    },
    reply: {
      code: (n: number) => { send: (body: unknown) => void };
      sent?: boolean;
    }
  ): Promise<void> {
    const method = request.method?.toUpperCase() ?? 'GET';
    // A CORS preflight carries no data and must work so the till can show the refusal.
    if (method === 'OPTIONS') return;
    if (method === 'GET' || method === 'HEAD') {
      // Reads are open under a plain expiry (and unlocked), as always. Only a BLOCKED licence
      // locks them, apart from the list above. The list is checked first so those calls never
      // wait for an evaluation.
      if (isBlockedReadAllowed(request.url ?? '')) return;
      const readState = await this.getHardLockState();
      if (!isBlockedLock(readState)) return;
      // A suspended licence may still reverse a receipt (stornoPassesLock), so it may also find it:
      // the list of recent receipts and the fiscal queue. Cancelled and revoked keep them locked.
      if (suspendedMayFindReceipt(request.url ?? '', readState)) return;
      // Every KDS read (the local board, the expo and station reads the proxy forwards, the
      // socket) answers as the kitchen gate does: kds-web tells a blocked board from an expired one
      // by the KDS_LICENCE_LOCKED body, and the generic body under ENTITLEMENT_EXPIRED (a
      // cancelled subscription) would read as a soft expiry.
      if (isKdsPath(cleanPathname(request.url ?? ''))) {
        const verdict = judgeKdsLicence(readState, { kind: 'read' });
        if (!verdict.allow) {
          reply.code(verdict.status).send(verdict.body);
          return;
        }
      }
      this.refuse(reply, readState, 'unmapped_route');
      return;
    }

    const url = request.url ?? '';
    // Exemptions are exact method + clean pathname pairs (no query string, never a substring or
    // a prefix); an ambiguous path (dot segments, '//', escapes, ';', '#') is never exempt.
    const path = cleanPathname(url);
    if (isExemptRoute(method, path)) {
      return;
    }

    const state = await this.getHardLockState();
    if (!state.isLocked) {
      return;
    }

    // The kitchen socket's ticket (core/ws-ticket.ts) is a read in everything but its verb: the
    // socket it opens only pushes the board. Under a plain expiry the REST board stays readable
    // (licenceLock 'expired'), so the ticket must too, or the screen falls back to polling for
    // the whole expiry. The kitchen gate decides, as for every other KDS read: a blocked licence
    // answers its own 423 body, and the socket re-checks the licence on every push.
    if (method === 'POST' && path === '/api/ws-ticket') {
      const verdict = judgeKdsLicence(state, { kind: 'read' });
      if (verdict.allow) return;
      reply.code(verdict.status).send(verdict.body);
      return;
    }

    // The action comes only from the ALLOWLISTED_ROUTES table (exact method + pathname), never
    // from the request: an X-Action header or a body field is client-controlled, and an action
    // derived from the resource name would let one configured value unlock a whole prefix.
    // A route that is not in the table has no action and stays locked.
    const action = allowlistedRouteAction(method, path);

    if (action !== undefined && this.isActionAllowed(action)) {
      this.auditAllowlistPass(request.device?.id, method, path, action, state);
      return;
    }

    if (
      method === 'POST' &&
      path !== null &&
      (REFUND_ROUTE.test(path) || APPROVAL_ROUTE.test(path)) &&
      stornoPassesLock(state)
    ) {
      this.auditAllowlistPass(request.device?.id, method, path, 'fiscal_refund', state);
      return;
    }

    this.refuse(reply, state, action ?? 'unmapped_route');
  }

  private refuse(
    reply: { code: (n: number) => { send: (body: unknown) => void } },
    state: HardLockState,
    requestedAction: string
  ): void {
    reply.code(423).send({
      error: 'Locked',
      message: 'Gateway je zaključan; dozvoljene su samo radnje sa liste.',
      reason: state.reason,
      reasonCode: state.reasonCode,
      ...plainExpiryField(state),
      allowlistedActions: state.allowlistedActions,
      requestedAction,
      retryAfter: 60,
    });
  }

  /**
   * Second stage, registered as a preHandler (the body only exists after parsing, so the
   * onRequest middleware cannot read it). While locked, POST /print/jobs prints receipts only:
   * a kitchen ticket or any other document type is refused with 423.
   */
  async hardLockPreHandler(
    request: {
      method?: string;
      url?: string;
      body?: unknown;
      tenantId?: string;
      locationId?: string;
    },
    reply: { code: (n: number) => { send: (body: unknown) => void } }
  ): Promise<void> {
    if (request.method?.toUpperCase() !== 'POST') return;
    if (cleanPathname(request.url ?? '') !== '/print/jobs') return;

    const state = await this.getHardLockState();
    if (!state.isLocked) return;

    // documentType is a client label, so on its own it proves nothing: the document must be a bill
    // of this device's tenant and location that was paid in full. The scope comes from the
    // authenticated device, never from the body.
    // The bytes come from the client (the gateway has no receipt renderer), so the request is also
    // bounded: a receipt-sized payload, to an active printer of this location.
    const body = request.body as
      | { documentType?: unknown; documentId?: unknown; printerId?: unknown; payload?: unknown }
      | undefined;
    const isPreBill = body?.documentType === 'prebill';
    // A pre-bill's id carries a suffix (several may be printed for one bill); the bill is what
    // comes before it, and only an id of exactly that shape is accepted.
    const orderId =
      typeof body?.documentId === 'string'
        ? isPreBill
          ? PREBILL_DOCUMENT_ID.exec(body.documentId)?.[1]
          : body.documentId
        : undefined;
    if (
      (body?.documentType === 'receipt' || isPreBill) &&
      orderId &&
      typeof body?.payload === 'string' &&
      body.payload.length <= (isPreBill ? LOCKED_PREBILL_PAYLOAD_MAX : LOCKED_PRINT_PAYLOAD_MAX) &&
      typeof body.printerId === 'string' &&
      request.tenantId &&
      this.deps.isLocationPrinter?.({ locationId: request.locationId ?? '' }, body.printerId) ===
        true &&
      // A receipt is for a bill paid in full; a pre-bill is for one still open.
      (isPreBill ? this.deps.isOpenOrder : this.deps.isPaidOrder)?.(
        { tenantId: request.tenantId, locationId: request.locationId ?? '' },
        orderId
      ) === true &&
      // Last, because it records the attempt: only a request that is otherwise allowed counts.
      (!isPreBill ||
        this.takePreBillSlot(`${request.tenantId}/${request.locationId ?? ''}/${orderId}`))
    ) {
      return;
    }

    reply.code(423).send({
      error: 'Locked',
      message: 'Gateway je zaključan; dok je zaključan može da se štampa samo račun.',
      reason: state.reason,
      reasonCode: state.reasonCode,
      ...plainExpiryField(state),
      allowlistedActions: state.allowlistedActions,
      requestedAction: 'print_receipt',
      retryAfter: 60,
    });
  }

  /** True and recorded when this bill may have another pre-bill printed within the minute. */
  private takePreBillSlot(key: string): boolean {
    const now = (this.deps.monotonicMs ?? (() => performance.now()))();
    const recent = (this.preBillStamps.get(key) ?? []).filter((t) => now - t < PREBILL_WINDOW_MS);
    if (recent.length >= LOCKED_PREBILL_MAX_PER_MINUTE) {
      this.preBillStamps.set(key, recent);
      return false;
    }
    recent.push(now);
    // Re-insert so the Map's order is least recently used first, then trim it.
    this.preBillStamps.delete(key);
    this.preBillStamps.set(key, recent);
    while (this.preBillStamps.size > PREBILL_TRACKED_BILLS_MAX) {
      const oldest = this.preBillStamps.keys().next().value;
      if (oldest === undefined) break;
      this.preBillStamps.delete(oldest);
    }
    return true;
  }

  async forceRefresh(): Promise<HardLockState> {
    this.cachedHardLockState = null;
    this.lastStateEvalAt = 0;
    this.lastCloudCheckAt = 0;
    this.lastCloudReachable = await this.checkCloudReachable();
    this.lastCloudCheckAt = Date.now();
    return this.getHardLockState();
  }

  async getStatus(): Promise<{
    isLocked: boolean;
    reason: string;
    reasonCode?: string;
    lastCloudCheck: string;
    cloudReachable: boolean;
    clockTamperSuspected: boolean;
    lastTrustedCentralTime: string | null;
    lastActivatedRevision: number;
    licence: LicenceSnapshot | null;
    warning?: string;
    expiresAt?: string;
  }> {
    const state = await this.getHardLockState();
    return {
      isLocked: state.isLocked,
      reason: state.reason,
      reasonCode: state.reasonCode,
      lastCloudCheck: new Date(this.lastCloudCheckAt).toISOString(),
      cloudReachable: this.lastCloudReachable,
      clockTamperSuspected: state.clockTamperSuspected ?? false,
      lastTrustedCentralTime: this.deps.clock.getLastTrustedTime(),
      lastActivatedRevision: state.licence?.revision ?? 0,
      licence: state.licence ?? null,
      ...(state.warning ? { warning: state.warning, expiresAt: state.expiresAt } : {}),
    };
  }
}
