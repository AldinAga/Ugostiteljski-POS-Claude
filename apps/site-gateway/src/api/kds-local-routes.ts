/**
 * The gateway's own kitchen routes (Phase 1 of docs/superpowers/specs/2026-12-22-gateway-local-kds-plan.md):
 *
 *   GET   /api/backend/kds/board                  the kitchen board, from the cloud or from here
 *   PATCH /api/backend/kds/items/:itemId/bump     move an item forward, through the local queue
 *   GET   /api/backend/kds/expo                   the expo view, from the cloud or from here
 *
 * They are registered by cloud-proxy.ts inside its own scope, after the onRequest hook (so the
 * terminal is authenticated and the Origin is checked) and next to the http-proxy wildcard, which
 * a static route beats. Every other `/api/backend/*` call still goes to the cloud untouched.
 *
 * Every route checks the licence FIRST, GET included (components/kds/kds-licence-gate.ts): the hard
 * lock lets every GET through, so it cannot be relied on for reading.
 *
 * WHO MAY BUMP. The cloud authorises a kitchen screen that has no employee session by its terminal
 * identity alone (KDS_TERMINAL_PERMISSIONS: kds.orders.view, kds.bump_ticket, kds.recall_ticket;
 * the sync contract, section 8, adds no new right). The local path asks for the same thing: an
 * authenticated `kds` terminal. A request that DOES carry an employee session (a bearer token or
 * a session cookie) is judged by the cloud against that employee's permissions, which the gateway
 * cannot evaluate, so it is never answered here: it goes to the cloud, and without the cloud it is
 * refused (503 not sent, 504 result unknown), never allowed on the strength of the terminal. A 403
 * leaves here only when it is the cloud's own authorisation answer.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { HardLockState } from '../components/hard-lock.js';
import { judgeKdsLicence } from '../components/kds/kds-licence-gate.js';
import {
  UNROUTED_STATION_ID,
  UNROUTED_STATION_NAME,
  buildExpo,
} from '../components/kds/kds-local-expo.js';
import { KdsSourceSelector } from '../components/kds/kds-source-selector.js';
import type { KdsScope, LocalKdsService } from '../components/kds/local-kds.service.js';

/** What the cloud answered to a forwarded request. A request that got no answer throws instead. */
export interface CloudBoardAnswer {
  status: number;
  contentType: string | null;
  body: string;
}

export interface LocalKdsRouteDeps {
  service: LocalKdsService;
  /** The licence state, as the hard lock computes it (offline, from the signed licence). */
  getLicenceState: () => Promise<Pick<HardLockState, 'isLocked' | 'reasonCode' | 'plainExpiry'>>;
  fetchCloudBoard: (request: FastifyRequest) => Promise<CloudBoardAnswer>;
  /**
   * Sends a bump to the cloud as the terminal, unchanged. Used for an item this gateway has no row
   * for (a QR or pickup order, an item sent before the upgrade) and for a request that carries an
   * employee session. Absent = those bumps cannot be answered and say so.
   */
  forwardCloudBump?: (
    request: FastifyRequest,
    itemId: string,
    body: unknown
  ) => Promise<CloudBoardAnswer>;
  /**
   * Asks the cloud for the station list (GET /kds/stations, same query), as the terminal. Absent =
   * the stations route is not served here and goes to the cloud like every other call.
   */
  fetchCloudStations?: (request: FastifyRequest) => Promise<CloudBoardAnswer>;
  /**
   * Asks the cloud for the expo view (GET /kds/expo, same query), as the terminal. Absent = the expo
   * route is not served here and goes to the cloud like every other call.
   */
  fetchCloudExpo?: (request: FastifyRequest) => Promise<CloudBoardAnswer>;
  /**
   * Sends a recall to the cloud as the terminal, unchanged. Absent = the recall route is not served
   * here and goes to the cloud like every other call.
   */
  forwardCloudRecall?: (
    request: FastifyRequest,
    itemId: string,
    body: unknown
  ) => Promise<CloudBoardAnswer>;
  /**
   * One selector per kitchen screen (key: tenant|location|device): the failure run that drives the
   * hysteresis is that screen's own, so one screen failing twice does not push another to the
   * local board, and a good answer to one does not reset another's run. A seam for tests.
   */
  selectorFor?: (screenKey: string) => KdsSourceSelector;
  /**
   * How long the last good cloud board may be shown after ONE failed request, before the 503 with
   * a retry hint. The second failure in a row switches to the local board (the selector's rule).
   */
  staleBoardMs?: number;
  /** A clock in ms; a seam for tests. */
  now?: () => number;
  /**
   * Serve the gateway's own board while it holds changes the cloud has not acknowledged, even
   * when the cloud answers. Off by default, and main.ts leaves it off on purpose: the local board
   * only knows orders sent from this gateway, so with it on a cloud-origin ticket (QR, another
   * site device) would be missing until the queue has drained. The cost of "off" is covered
   * differently: the cloud's board is overlaid with the local bumps it has not heard yet.
   */
  serveLocalWhilePending?: boolean;
  /** Hands the local board builder to the local kitchen socket once the routes are registered. */
  onLocalBoard?: (build: LocalBoardFn) => void;
}

/**
 * The body GET /api/backend/kds/board answers from the gateway's own data, for the local kitchen
 * socket (/ws/kds-local) to send as board:sync. 'refused' = the cloud has refused this screen, which
 * a refused terminal must not be shown a board past.
 */
export type LocalBoardResult =
  { kind: 'board'; body: Record<string, unknown> } | { kind: 'refused' };
export type LocalBoardFn = (
  kds: KdsScope,
  stationId: string | undefined,
  licenceLock: 'expired' | null
) => LocalBoardResult;

const BUMP_TARGETS = new Set(['preparing', 'ready']);
const DEFAULT_STALE_BOARD_MS = 15_000;
const RETRY_AFTER_SECONDS = 2;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The cloud's session cookies (cloud-api common/auth/session-auth.constants.ts).
const SESSION_COOKIE = /(?:^|;\s*)(?:tenant|pos|kds|admin)_access_token=/;

function localScope(request: FastifyRequest): KdsScope | null {
  const device = request.device;
  if (!device || !device.locationId) return null;
  return { tenantId: device.tenantId, locationId: device.locationId, deviceId: device.id };
}

/** What identifies one kitchen screen: its failure run and its cached board are keyed by this. */
const screenKey = (kds: KdsScope): string => [kds.tenantId, kds.locationId, kds.deviceId].join('|');

function refuse(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.status(status).send({ statusCode: status, code, message });
}

/** True when the cloud would judge this request by an employee's permissions, not the terminal's. */
function carriesEmployeeSession(request: FastifyRequest): boolean {
  const { authorization, cookie } = request.headers;
  return (
    (typeof authorization === 'string' && authorization.startsWith('Bearer ')) ||
    (typeof cookie === 'string' && SESSION_COOKIE.test(cookie))
  );
}

// The parts of a cloud board item the overlay reads; everything else is passed on untouched.
interface CloudBoardItem {
  id?: unknown;
  status?: unknown;
  pendingSync?: unknown;
  revision?: unknown;
  readyAt?: unknown;
  [key: string]: unknown;
}

const CLOUD_RANK: Record<string, number> = { sent: 0, queued: 0, preparing: 1, ready: 2 };

/**
 * The cloud's board, with the local bumps it has not heard yet laid over it. The board is read
 * before the outbox event is delivered, so without this the item the cook just moved would jump
 * back until the next poll after delivery. Only moves an item FORWARD, never touches the rest.
 */
function overlayPendingBumps(
  answer: CloudBoardAnswer,
  pending: ReturnType<LocalKdsService['pendingItems']>,
  failed: ReturnType<LocalKdsService['failedItems']>,
  held: ReturnType<LocalKdsService['heldOrders']> = [],
  voided: ReadonlySet<string> = new Set()
): string {
  if (
    answer.status !== 200 ||
    (pending.length === 0 && failed.length === 0 && held.length === 0 && voided.size === 0)
  ) {
    return answer.body;
  }
  let board: {
    orders?: Array<{ orderId?: unknown; items?: CloudBoardItem[]; readyItems?: CloudBoardItem[] }>;
  };
  try {
    board = JSON.parse(answer.body);
  } catch {
    return answer.body;
  }
  if (!board || !Array.isArray(board.orders)) return answer.body;
  const byId = new Map(pending.map((p) => [p.itemId, p]));
  const failedById = new Map(failed.map((f) => [f.itemId, f]));
  let changed = false;
  // A dish voided at the till that the cloud has not heard about yet (the void is still queued, or
  // dead-lettered) is still LIVE on the cloud's board, in any list and at any status. The till's
  // word wins here: the cloud copy leaves the board and the struck-through held copy is added below.
  // Every voided id, not only the held ones: a void with no kitchen row, or one older than the
  // hold time, has no held copy but is still live on the cloud's board until the cloud hears it.
  const isTillCancelled = (item: CloudBoardItem) =>
    typeof item.id === 'string' && voided.has(item.id);
  // Orders that had a dish when the cloud sent them: if this function leaves one with none, the
  // card would be a number and a table with nothing under it, so it is dropped (below). An order the
  // cloud itself sent empty is left as it came.
  const hadDishes = new Set(
    board.orders.filter((o) => (o.items?.length ?? 0) + (o.readyItems?.length ?? 0) > 0)
  );
  for (const order of board.orders) {
    if (Array.isArray(order.readyItems) && order.readyItems.some(isTillCancelled)) {
      changed = true;
      order.readyItems = order.readyItems.filter((i) => !isTillCancelled(i));
    }
    if (!Array.isArray(order.items)) continue;
    const stay: CloudBoardItem[] = [];
    for (const item of order.items) {
      if (isTillCancelled(item)) {
        changed = true;
        continue;
      }
      const local = typeof item.id === 'string' ? byId.get(item.id) : undefined;
      const cloudRank = CLOUD_RANK[String(item.status)] ?? 0;
      // The cloud refused the kitchen's latest bump and still shows an older status: say so, and
      // leave the cloud's own status alone. The two fields are ABSENT unless true.
      const refused = typeof item.id === 'string' ? failedById.get(item.id) : undefined;
      if (!local && refused && (CLOUD_RANK[refused.status] ?? 0) > cloudRank) {
        changed = true;
        stay.push({ ...item, syncFailed: true, syncFailedReason: refused.reason });
        continue;
      }
      if (!local || (CLOUD_RANK[local.status] ?? 0) <= cloudRank) {
        stay.push(item);
        continue;
      }
      changed = true;
      const moved = { ...item, status: local.status, pendingSync: true, revision: local.revision };
      if (local.status === 'ready') {
        order.readyItems = [...(order.readyItems ?? []), { ...moved, readyAt: local.readyAt }];
      } else {
        stay.push(moved);
      }
    }
    order.items = stay;
  }
  // Items the cloud board no longer lists (cancelled there) whose tap the cloud refused: the kitchen
  // still sees them, flagged, in their order (or as an order of their own). Never one the cloud
  // board lists itself: that one is flagged in place above.
  const listed = new Set(
    board.orders.flatMap((o) => [...(o.items ?? []), ...(o.readyItems ?? [])].map((i) => i.id))
  );
  for (const extra of held) {
    const items = extra.items.filter((i) => !listed.has(i.id));
    const readyItems = extra.readyItems.filter((i) => !listed.has(i.id));
    if (items.length === 0 && readyItems.length === 0) continue;
    changed = true;
    const home = board.orders.find((o) => o.orderId === extra.orderId);
    if (home) {
      home.items = [...(home.items ?? []), ...(items as unknown as CloudBoardItem[])];
      home.readyItems = [
        ...(home.readyItems ?? []),
        ...(readyItems as unknown as CloudBoardItem[]),
      ];
    } else {
      board.orders.push({ ...extra, items, readyItems } as never);
    }
  }
  const before = board.orders.length;
  board.orders = board.orders.filter(
    (o) => !hadDishes.has(o) || (o.items?.length ?? 0) + (o.readyItems?.length ?? 0) > 0
  );
  if (board.orders.length !== before) changed = true;
  return changed ? JSON.stringify(board) : answer.body;
}

export function registerLocalKdsRoutes(scope: FastifyInstance, deps: LocalKdsRouteDeps): void {
  const selectors = new Map<string, KdsSourceSelector>();
  const selectorOf = (kds: KdsScope): KdsSourceSelector => {
    const key = screenKey(kds);
    let selector = selectors.get(key);
    if (!selector) {
      selector = deps.selectorFor ? deps.selectorFor(key) : new KdsSourceSelector();
      selectors.set(key, selector);
    }
    return selector;
  };
  const now = deps.now ?? (() => Date.now());
  const staleBoardMs = deps.staleBoardMs ?? DEFAULT_STALE_BOARD_MS;

  // station UUID -> code, learned from the cloud's own answers (the gateway holds no station
  // data), and the last good board per screen and query.
  const stationCodes = new Map<string, string>();
  const lastGoodBoard = new Map<string, { answer: CloudBoardAnswer; at: number }>();

  const learnStation = (answer: CloudBoardAnswer, requested: string | undefined) => {
    if (answer.status !== 200 || !requested) return;
    try {
      const station = (JSON.parse(answer.body) as { station?: { id?: unknown; code?: unknown } })
        .station;
      if (station?.id === requested && typeof station.code === 'string' && station.code) {
        stationCodes.set(requested, station.code);
      }
    } catch {
      // Not a board we can read: nothing to learn.
    }
  };

  // `tenant|table id` -> table name, learned from the cloud's own boards: the gateway holds no
  // table data (a local order stores only table_id), and kds-web would print "Sto <guests>" for a
  // null name. shortcut: in memory only, so a table never named since this process started stays
  // null on the local board; upgrade by having the till send the name with the order.
  const tableNames = new Map<string, string>();
  const learnTables = (kds: KdsScope, answer: CloudBoardAnswer) => {
    if (answer.status !== 200) return;
    try {
      const orders = (JSON.parse(answer.body) as { orders?: unknown }).orders;
      if (!Array.isArray(orders)) return;
      for (const o of orders as Array<{ tableId?: unknown; tableName?: unknown }>) {
        if (typeof o?.tableId === 'string' && typeof o.tableName === 'string' && o.tableName) {
          tableNames.set(`${kds.tenantId}|${o.tableId}`, o.tableName);
        }
      }
    } catch {
      // Not a board we can read: nothing to learn.
    }
  };

  // Copies a good cloud board into the gateway's SQLite (kds-cloud-mirror.ts) so the local board can
  // show it when the cloud is gone. The key is the query as the screen sent it, so the copy is what
  // THAT screen saw. A failure here must never fail or delay the board the screen is waiting for.
  const notBoardWarnedAt = new Map<string, number>();
  const mirrorBoard = (
    request: FastifyRequest,
    kds: KdsScope,
    station: string | undefined,
    answer: CloudBoardAnswer
  ) => {
    try {
      if (answer.status === 401 || answer.status === 403) {
        // The cloud refuses this terminal: its copy must not outlive that on the local board. A
        // request that carried an employee session was judged by that session, so its refusal (an
        // expired login) says nothing about the terminal and the copy stays.
        if (!carriesEmployeeSession(request)) deps.service.forgetCloudBoard(kds, station ?? '');
        return;
      }
      if (answer.status !== 200) return;
      if (!deps.service.mirrorCloudBoard(kds, station ?? '', answer.body)) {
        // A 200 that is not a board is ignored, and the copy stays as it was. Say so (once a minute
        // per screen) so an empty mirror can be told apart from a body the parser could not read.
        const key = screenKey(kds);
        if (now() - (notBoardWarnedAt.get(key) ?? -Infinity) >= 60_000) {
          notBoardWarnedAt.set(key, now());
          request.log.warn?.(
            { status: answer.status, bytes: answer.body.length, station },
            'KDS mirror: the cloud answered 200 but not with a board (no "orders" array); copy left as it was'
          );
        }
      }
    } catch (err) {
      request.log.warn?.({ err }, 'Could not mirror the cloud KDS board');
    }
  };

  // Screens whose last cloud answer was a 401/403: the cloud refuses this terminal, so a bump from it
  // goes to the cloud (which refuses it too) instead of being accepted on the local board.
  // The refusal itself is kept: while the cloud cannot be asked, the screen is told the same thing
  // again, never shown the local board (a 502 after a 401 must not hand a refused terminal the
  // kitchen's orders).
  const refusedScreens = new Map<string, CloudBoardAnswer>();
  const noteRefusal = (request: FastifyRequest, kds: KdsScope, answer: CloudBoardAnswer) => {
    if (answer.status === 401 || answer.status === 403) {
      // A request that carried an employee session was judged by that session: its 401 is an
      // expired login, which says nothing about the terminal (same rule as the copy's deletion).
      if (!carriesEmployeeSession(request)) refusedScreens.set(screenKey(kds), answer);
    } else if (answer.status >= 200 && answer.status < 300) {
      // The cloud accepted this terminal again. Any other answer (a 404, a 409, a licence 402 that is
      // not an expiry) says nothing about whether it still refuses it, so the refusal stands.
      refusedScreens.delete(screenKey(kds));
    } else if (answer.status === 402 && /"code"\s*:\s*"subscription_expired"/.test(answer.body)) {
      refusedScreens.delete(screenKey(kds));
    }
  };
  /** The cloud's last refusal of this screen, replayed, or null when it has not refused it. */
  const replayRefusal = (reply: FastifyReply, kds: KdsScope) => {
    const answer = refusedScreens.get(screenKey(kds));
    if (!answer) return null;
    if (answer.contentType) reply.header('content-type', answer.contentType);
    return reply.header('x-kds-source', 'cloud').status(answer.status).send(answer.body);
  };

  // kds-web asks by the station's UUID, but a local row carries the station CODE (as the cloud's
  // items do). A UUID has to be mapped to the code the rows carry. Unmapped (no board of that
  // station was answered by the cloud since this process started) it must NOT filter: an empty
  // board in a kitchen is the worst answer, so every routed local item is shown and the answer
  // says so.
  const resolveStation = (stationId: string | undefined) => {
    let keys: string[] | undefined;
    let code: string | undefined;
    let stationFilter: 'none' | 'applied' | 'unresolved' = 'none';
    if (stationId && !UUID.test(stationId)) {
      keys = [stationId];
      code = stationId;
      stationFilter = 'applied';
    } else if (stationId) {
      code = stationCodes.get(stationId);
      if (code) {
        keys = [stationId, code];
        stationFilter = 'applied';
      } else {
        stationFilter = 'unresolved';
      }
    }
    return { keys, code, stationFilter };
  };

  /** The gateway's own board as a plain body: what the route sends and the local socket pushes. */
  const localBoardBody = (
    request: Pick<FastifyRequest, 'log'>,
    kds: KdsScope,
    stationId: string | undefined,
    licenceLock: 'expired' | null
  ): Record<string, unknown> => {
    const { keys, code, stationFilter } = resolveStation(stationId);
    if (stationFilter === 'unresolved') {
      request.log.warn?.(
        { stationId },
        'Local KDS board: station id is not known here yet, showing every routed item'
      );
    }
    const board = deps.service.board(kds, { stationId: keys, mirrorKey: stationId ?? '' });
    return {
      station: { id: stationId ?? 'local', code: code ?? 'LOCAL', name: 'Lokalna tabla' },
      orders: board.orders.map((o) => ({
        ...o,
        tableName:
          o.tableName ?? ((o.tableId && tableNames.get(`${kds.tenantId}|${o.tableId}`)) || null),
      })),
      source: 'local',
      // When the cloud's board of THIS screen was last copied here; kds-web shows "Nije uživo od".
      lastSyncedAt: board.lastSyncedAt,
      // True = the gateway never saw this screen's cloud board and has no local order: an empty
      // list then means "unknown", not "quiet".
      mirrorEmpty: board.mirrorEmpty,
      pendingSyncCount: board.pendingSyncCount,
      unroutedCount: board.unroutedCount,
      otherStationCount: board.otherStationCount,
      stationFilter,
      licenceLock,
    };
  };

  const serveLocal = (
    request: FastifyRequest,
    reply: FastifyReply,
    kds: KdsScope,
    stationId: string | undefined,
    licenceLock: 'expired' | null
  ) => {
    const refused = replayRefusal(reply, kds);
    if (refused) return refused;
    return reply
      .header('x-kds-source', 'local')
      .send(localBoardBody(request, kds, stationId, licenceLock));
  };

  deps.onLocalBoard?.((kds, stationId, licenceLock) =>
    refusedScreens.has(screenKey(kds))
      ? { kind: 'refused' }
      : {
          kind: 'board',
          body: localBoardBody({ log: { warn: () => {} } } as never, kds, stationId, licenceLock),
        }
  );

  const sendCloudBoard = (
    reply: FastifyReply,
    kds: KdsScope,
    answer: CloudBoardAnswer,
    source: 'cloud' | 'cloud-stale',
    station: string | undefined
  ) => {
    if (answer.contentType) reply.header('content-type', answer.contentType);
    let held: ReturnType<LocalKdsService['heldOrders']> = [];
    try {
      held = deps.service.heldOrders(kds, {
        stationId: resolveStation(station).keys,
        mirrorKey: station ?? '',
      });
    } catch (err) {
      // The extras are a courtesy on top of the cloud's own board: never a reason to fail it, but
      // never silent either. Code and message only, no row data.
      reply.request.log.warn?.(
        {
          errCode: (err as { code?: unknown })?.code,
          errMessage: err instanceof Error ? err.message : String(err),
          station,
        },
        'KDS board: could not read the held items; the cloud board is sent without them'
      );
    }
    return reply
      .header('x-kds-source', source)
      .status(answer.status)
      .send(
        overlayPendingBumps(
          answer,
          deps.service.pendingItems(kds),
          deps.service.failedItems(kds),
          held,
          deps.service.voidedItemIds(kds)
        )
      );
  };

  scope.get('/api/backend/kds/board', async (request, reply) => {
    const kds = localScope(request);
    if (!kds) return refuse(reply, 400, 'KDS_LOCATION_REQUIRED', 'Uređaj nema lokaciju.');
    const stationId = (request.query as { stationId?: unknown } | undefined)?.stationId;
    const station = typeof stationId === 'string' && stationId ? stationId : undefined;

    const verdict = judgeKdsLicence(await deps.getLicenceState(), { kind: 'read' });
    if (!verdict.allow) return reply.status(verdict.status).send(verdict.body);
    const selector = selectorOf(kds);
    // A real expiry: the cloud would answer 402, the kitchen keeps its board.
    if (verdict.licenceLock === 'expired')
      return serveLocal(request, reply, kds, station, 'expired');

    if (selector.source() === 'local') {
      // Never wait for a dead cloud on a polling screen; look again at most every interval.
      if (selector.shouldProbe()) {
        void deps.fetchCloudBoard(request).then(
          (answer) => {
            learnStation(answer, station);
            learnTables(kds, answer);
            mirrorBoard(request, kds, station, answer);
            // Any answer below 500 is a reachable cloud, a 401/403 included: it is there and refuses
            // THIS terminal. The screen must go back to the cloud path so that refusal reaches it
            // (a revoked terminal kept on the local board would keep its orders and keep bumping).
            if (answer.status < 500) noteRefusal(request, kds, answer);
            selector.report(answer.status < 500);
          },
          () => selector.report(false)
        );
      }
      return serveLocal(request, reply, kds, station, null);
    }
    if (deps.serveLocalWhilePending && deps.service.pendingSyncCount(kds) > 0) {
      return serveLocal(request, reply, kds, station, null);
    }

    const cacheKey = `${screenKey(kds)}|${request.url}`;
    // One failed request is not an outage (the selector needs two in a row): the last good answer
    // for this screen is shown while it is fresh, else a 503 the screen retries on its next poll.
    // The second failure flips the selector and the local board answers.
    const degraded = () => {
      selector.report(false);
      if (selector.source() === 'local') return serveLocal(request, reply, kds, station, null);
      const hit = lastGoodBoard.get(cacheKey);
      if (hit && now() - hit.at <= staleBoardMs) {
        return sendCloudBoard(reply, kds, hit.answer, 'cloud-stale', station);
      }
      return reply.status(503).header('retry-after', String(RETRY_AFTER_SECONDS)).send({
        statusCode: 503,
        code: 'KDS_CLOUD_UNREACHABLE',
        message: 'Oblak trenutno ne odgovara. Tabla se osvežava ponovo.',
        retryAfterSeconds: RETRY_AFTER_SECONDS,
      });
    };

    let answer: CloudBoardAnswer;
    try {
      answer = await deps.fetchCloudBoard(request);
    } catch {
      return degraded();
    }
    if (answer.status >= 500) return degraded();
    selector.report(true);
    noteRefusal(request, kds, answer);
    // The cloud no longer accepts this terminal (revoked, session gone): its stale board must not
    // keep being shown on the next failure. Every query of this screen, not just this one.
    if (answer.status === 401 || answer.status === 403) {
      for (const key of lastGoodBoard.keys()) {
        if (key.startsWith(`${screenKey(kds)}|`)) lastGoodBoard.delete(key);
      }
    }
    if (answer.status === 402 && /"code"\s*:\s*"subscription_expired"/.test(answer.body)) {
      return serveLocal(request, reply, kds, station, 'expired');
    }
    learnStation(answer, station);
    learnTables(kds, answer);
    mirrorBoard(request, kds, station, answer);
    if (answer.status === 200) {
      lastGoodBoard.set(cacheKey, { answer, at: now() });
      for (const [key, entry] of lastGoodBoard) {
        if (now() - entry.at > staleBoardMs) lastGoodBoard.delete(key);
      }
    }
    return sendCloudBoard(reply, kds, answer, 'cloud', station);
  });

  scope.patch('/api/backend/kds/items/:itemId/bump', async (request, reply) => {
    if (request.device?.deviceType !== 'kds') {
      return refuse(
        reply,
        403,
        'KDS_DEVICE_REQUIRED',
        'Samo kuhinjski ekran može da pomera stavke.'
      );
    }
    const kds = localScope(request);
    if (!kds) return refuse(reply, 400, 'KDS_LOCATION_REQUIRED', 'Uređaj nema lokaciju.');

    const { itemId } = request.params as { itemId: string };
    const body = (request.body ?? {}) as {
      orderId?: unknown;
      toStatus?: unknown;
      employeeId?: unknown;
    };
    if (typeof body.orderId !== 'string' || !body.orderId) {
      return refuse(reply, 400, 'KDS_INVALID_REQUEST', 'Nedostaje broj narudžbe.');
    }
    if (typeof body.toStatus !== 'string' || !BUMP_TARGETS.has(body.toStatus)) {
      return refuse(reply, 400, 'KDS_TRANSITION_NOT_ALLOWED', 'Ovaj prelaz nije dozvoljen.');
    }

    // The licence is judged on whether the item EXISTS for this terminal's tenant and location:
    // under an expiry only an item already in the kitchen can still be finished.
    const known = deps.service.itemExists(kds, itemId);
    const verdict = judgeKdsLicence(await deps.getLicenceState(), {
      kind: 'bump',
      itemExists: known,
    });
    if (!verdict.allow) return reply.status(verdict.status).send(verdict.body);

    // A 403 leaves here ONLY as the cloud's own authorisation answer. Everything else that goes
    // wrong on the way is a 5xx: a bump that was never sent (no forwarder: 503, safe to retry), or
    // one that was sent and got no answer in time (504: the cloud may well have applied it, and the
    // terminal must look at the board instead of guessing).
    const viaCloud = async (notSent: { code: string; message: string }) => {
      if (!deps.forwardCloudBump) return refuse(reply, 503, notSent.code, notSent.message);
      let answer: CloudBoardAnswer;
      try {
        answer = await deps.forwardCloudBump(request, itemId, request.body);
      } catch (err) {
        request.log.warn?.({ err, itemId }, 'Forwarded KDS bump got no answer from the cloud');
        return reply.status(504).send({
          statusCode: 504,
          code: 'KDS_BUMP_RESULT_UNKNOWN',
          message: 'Nije poznato da li je promena primljena. Osvežite tablu pa proverite stavku.',
          refreshBoard: true,
        });
      }
      if (answer.contentType) reply.header('content-type', answer.contentType);
      return reply.header('x-kds-source', 'cloud').status(answer.status).send(answer.body);
    };

    if (refusedScreens.has(screenKey(kds))) {
      return viaCloud({
        code: 'KDS_CLOUD_UNREACHABLE',
        message: 'Oblak trenutno ne odgovara. Pokusajte ponovo.',
      });
    }
    if (carriesEmployeeSession(request)) {
      return viaCloud({
        code: 'KDS_EMPLOYEE_SESSION_UNVERIFIABLE',
        message: 'Prava zaposlenog se ne mogu proveriti bez veze sa oblakom.',
      });
    }
    // An item the cloud cancelled (held on the board only to show the refusal): never live again.
    if (!known && deps.service.isOffBoardItem(kds, itemId)) {
      return refuse(reply, 409, 'KDS_ITEM_CANCELLED', 'Stavka je stornirana.');
    }
    // A MIRRORED item (a copy of the cloud's board, kds-cloud-mirror.ts): the gateway has no row to
    // bump. While the cloud answers, the forward below is the right path. Without it, the tap is
    // queued as the same kds.item.bumped.offline event a local item makes (the cloud applies it by
    // the cloud ids the mirror holds) and answered 202 with pendingSync: it is shown as NOT YET
    // SENT, never as confirmed.
    const queueMirrored =
      !known &&
      deps.service.isMirroredItem(kds, itemId) &&
      (selectorOf(kds).source() === 'local' || !deps.forwardCloudBump);
    // Unknown here: not an item this gateway sent (QR, pickup, sent before the upgrade). The cloud
    // owns it. Under a real expiry it never gets here (402 above). Without the cloud it stays an
    // honest refusal, not a 404 that would say the item does not exist.
    if (!known && !queueMirrored && deps.forwardCloudBump) {
      return viaCloud({
        code: 'KDS_CLOUD_UNREACHABLE',
        message: 'Stavka nije u lokalnoj tabli, a oblak ne odgovara. Pokušajte ponovo.',
      });
    }

    let result;
    try {
      const input = {
        orderId: body.orderId,
        toStatus: body.toStatus as 'preparing' | 'ready',
        employeeId: typeof body.employeeId === 'string' ? body.employeeId : null,
      };
      result = queueMirrored
        ? deps.service.bumpMirrored(kds, itemId, input)
        : deps.service.bump(kds, itemId, input);
    } catch (err) {
      request.log.error({ err }, 'Local KDS bump could not be written');
      // Never a 2xx for a write that did not commit.
      return refuse(
        reply,
        500,
        'KDS_LOCAL_WRITE_FAILED',
        'Promena nije sačuvana. Pokušajte ponovo.'
      );
    }

    switch (result.kind) {
      case 'accepted':
        return reply.status(202).send({
          itemId: result.itemId,
          orderId: result.orderId,
          status: result.status,
          revision: result.revision,
          pendingSync: true,
          syncFailed: false,
          syncFailedReason: null,
          // The new bump is the item's latest, so an earlier refusal no longer applies to it.
          source: 'local',
          licenceLock: verdict.licenceLock,
        });
      case 'noop':
        return reply.status(200).send({
          itemId: result.itemId,
          orderId: result.orderId,
          status: result.status,
          revision: result.revision,
          noop: true,
        });
      case 'cancelled':
        return refuse(reply, 409, result.code, 'Stavka je stornirana.');
      case 'backward':
        return refuse(reply, 409, 'KDS_TRANSITION_NOT_ALLOWED', 'Ovaj prelaz nije dozvoljen.');
      case 'not_found':
        return refuse(reply, 404, 'KDS_ITEM_NOT_FOUND', 'Stavka nije pronađena.');
    }
  });

  // GET /kds/stations: the cloud's answer while it answers, the last good one when it does not, so a
  // screen can still choose its station. The body is the cloud's own array (no field can be added to
  // it), so where it came from travels in headers.
  if (deps.fetchCloudStations) {
    const fetchStations = deps.fetchCloudStations;
    scope.get('/api/backend/kds/stations', async (request, reply) => {
      const kds = localScope(request);
      if (!kds) return refuse(reply, 400, 'KDS_LOCATION_REQUIRED', 'Uređaj nema lokaciju.');
      const raw = (request.query as { includeInactive?: unknown } | undefined)?.includeInactive;
      const includeInactive = raw === 'true' || raw === '1' || raw === true;

      const verdict = judgeKdsLicence(await deps.getLicenceState(), { kind: 'read' });
      if (!verdict.allow) return reply.status(verdict.status).send(verdict.body);
      const selector = selectorOf(kds);

      const readCache = () => {
        try {
          return deps.service.cloudStations(kds, includeInactive);
        } catch (err) {
          request.log.warn?.({ err }, 'Could not read the cached KDS station list');
          return null;
        }
      };
      const fromCache = () => {
        const cached = readCache();
        if (!cached) {
          return refuse(
            reply,
            503,
            'KDS_LOCAL_UNAVAILABLE',
            'Lista stanica nije dostupna bez veze sa oblakom. Pokušajte kad se veza vrati.'
          );
        }
        return reply
          .header('x-kds-source', 'local')
          .header('x-kds-last-synced-at', cached.lastSyncedAt)
          .send(cached.stations);
      };

      // A real expiry reads from the cache; with nothing cached it asks the cloud as before, which
      // is the only place the list can come from. A cloud already known to be down is not waited
      // for on every poll.
      if (verdict.licenceLock === 'expired' && readCache()) return fromCache();
      if (selector.source() === 'local' && !selector.shouldProbe()) return fromCache();

      let answer: CloudBoardAnswer;
      try {
        answer = await fetchStations(request);
      } catch {
        selector.report(false);
        return fromCache();
      }
      if (answer.status >= 500) {
        selector.report(false);
        return fromCache();
      }
      selector.report(true);
      if (answer.status === 402 && /"code"\s*:\s*"subscription_expired"/.test(answer.body)) {
        return fromCache();
      }
      try {
        if (answer.status === 401 || answer.status === 403) {
          // The cloud refuses this terminal: its cached lists must not outlive that. A request with an
          // employee session was judged by that session, which says nothing about the terminal.
          if (!carriesEmployeeSession(request)) deps.service.forgetCloudStations(kds);
        } else if (answer.status === 200) {
          deps.service.mirrorCloudStations(kds, includeInactive, answer.body);
        }
      } catch (err) {
        request.log.warn?.({ err }, 'Could not cache the KDS station list');
      }
      if (answer.contentType) reply.header('content-type', answer.contentType);
      return reply.header('x-kds-source', 'cloud').status(answer.status).send(answer.body);
    });
  }

  // GET /kds/expo: the cloud's answer while it answers; when it does not (down, 5xx, a real licence
  // expiry), the gateway's own view built from its kitchen rows and the cloud's last board copy
  // (kds-local-expo.ts), in the same shape. A 200 from the cloud is passed on untouched: its tickets
  // are the source of truth, and the screen polls again within seconds, so an unsynced local bump
  // shows after the outbox delivers it. Tenant and location come from the terminal, never the query.
  if (deps.fetchCloudExpo) {
    const fetchExpo = deps.fetchCloudExpo;
    scope.get('/api/backend/kds/expo', async (request, reply) => {
      const kds = localScope(request);
      if (!kds) return refuse(reply, 400, 'KDS_LOCATION_REQUIRED', 'Uređaj nema lokaciju.');

      const verdict = judgeKdsLicence(await deps.getLicenceState(), { kind: 'read' });
      if (!verdict.allow) return reply.status(verdict.status).send(verdict.body);
      const selector = selectorOf(kds);

      const serveLocalExpo = () => {
        const refused = replayRefusal(reply, kds);
        if (refused) return refused;
        try {
          const stations =
            deps.service.cloudStations(kds, true)?.stations ??
            deps.service.cloudStations(kds, false)?.stations ??
            [];
          const lines = buildExpo(deps.service.expoRows(kds), (key) => {
            if (!key) {
              return {
                stationId: UNROUTED_STATION_ID,
                stationCode: null,
                stationName: UNROUTED_STATION_NAME,
              };
            }
            const hit = stations.find((s) => s.id === key || s.code === key);
            if (hit) return { stationId: hit.id, stationCode: hit.code, stationName: hit.name };
            // Not in the cached list (never fetched): the key is a code, or a UUID with no name.
            return UUID.test(key)
              ? { stationId: key, stationCode: null, stationName: null }
              : { stationId: key, stationCode: key, stationName: key };
          }).map((o) => ({
            ...o,
            tableName:
              o.tableName ??
              ((o.tableId && tableNames.get(`${kds.tenantId}|${o.tableId}`)) || null),
          }));
          // Only the orders this gateway runs itself: a copy of the cloud's orders (QR, a till that
          // works through the cloud) could be hours old and bring back finished, cancelled or paid
          // ones. The screen is told so, instead of showing a quiet kitchen it cannot vouch for.
          return reply.header('x-kds-source', 'local').send({
            orders: lines,
            source: 'local',
            cloudOrdersHidden: true,
          });
        } catch (err) {
          request.log.warn?.({ err }, 'Could not build the local KDS expo view');
          return refuse(
            reply,
            503,
            'KDS_LOCAL_UNAVAILABLE',
            'Expo nije dostupan bez veze sa oblakom. Pokušajte kad se veza vrati.'
          );
        }
      };

      if (verdict.licenceLock === 'expired') return serveLocalExpo();
      // A cloud already known to be down is not waited for on every poll.
      if (selector.source() === 'local' && !selector.shouldProbe()) return serveLocalExpo();

      let answer: CloudBoardAnswer;
      try {
        answer = await fetchExpo(request);
      } catch {
        selector.report(false);
        return serveLocalExpo();
      }
      if (answer.status >= 500) {
        selector.report(false);
        return serveLocalExpo();
      }
      selector.report(true);
      noteRefusal(request, kds, answer);
      if (answer.status === 402 && /"code"\s*:\s*"subscription_expired"/.test(answer.body)) {
        return serveLocalExpo();
      }
      if (answer.contentType) reply.header('content-type', answer.contentType);
      return reply.header('x-kds-source', 'cloud').status(answer.status).send(answer.body);
    });
  }

  // PATCH /kds/items/:itemId/recall: never done on the gateway. Undoing a finish is the cloud's call
  // (it moves the item back and re-opens the ticket), and a recall sent while the `ready` it undoes
  // is still queued here would reach the cloud first. So: forward when the cloud is reachable and
  // nothing for this item is waiting in the queue, otherwise say the truth (409) and change nothing.
  if (deps.forwardCloudRecall) {
    const forwardRecall = deps.forwardCloudRecall;
    const needsCloud = (reply: FastifyReply) =>
      refuse(reply, 409, 'KDS_RECALL_NEEDS_CLOUD', 'Vraćanje stavke radi kad se veza vrati.');
    scope.patch('/api/backend/kds/items/:itemId/recall', async (request, reply) => {
      if (request.device?.deviceType !== 'kds') {
        return refuse(
          reply,
          403,
          'KDS_DEVICE_REQUIRED',
          'Samo kuhinjski ekran može da vraća stavke.'
        );
      }
      const kds = localScope(request);
      if (!kds) return refuse(reply, 400, 'KDS_LOCATION_REQUIRED', 'Uređaj nema lokaciju.');
      const { itemId } = request.params as { itemId: string };

      // The cloud keeps recall locked after a real expiry (it is not on its lapsed-licence list), so
      // an item that "does not exist" for the licence gate gives the same 402 here.
      const verdict = judgeKdsLicence(await deps.getLicenceState(), {
        kind: 'bump',
        itemExists: false,
      });
      if (!verdict.allow) return reply.status(verdict.status).send(verdict.body);

      if (deps.service.hasUndeliveredBump(kds, itemId)) return needsCloud(reply);
      // The cloud refused (or never got) this ready: no link will ever make the recall possible.
      if (deps.service.hasRefusedBump(kds, itemId)) {
        return refuse(reply, 409, 'KDS_RECALL_NOT_APPLICABLE', 'Stavka nije potvrđena u oblaku.');
      }
      if (selectorOf(kds).source() === 'local') return needsCloud(reply);

      let answer: CloudBoardAnswer;
      try {
        answer = await forwardRecall(request, itemId, request.body);
      } catch (err) {
        // Sent, no answer in time: the cloud may have applied it. A recall is not idempotent, so the
        // screen is told to look at the board instead of tapping again.
        request.log.warn?.({ err, itemId }, 'Forwarded KDS recall got no answer from the cloud');
        selectorOf(kds).report(false);
        return reply.status(504).send({
          statusCode: 504,
          code: 'KDS_RECALL_RESULT_UNKNOWN',
          message: 'Nije poznato da li je promena primljena. Osvežite tablu pa proverite stavku.',
          refreshBoard: true,
        });
      }
      selectorOf(kds).report(answer.status < 500);
      if (answer.status >= 200 && answer.status < 300) {
        try {
          deps.service.applyRecallFromCloud(kds, itemId);
        } catch (err) {
          // The cloud has it; the next board answer carries the state. Never turn its 2xx into a failure.
          request.log.warn?.({ err, itemId }, 'Could not mirror a recall the cloud accepted');
        }
      }
      if (answer.contentType) reply.header('content-type', answer.contentType);
      return reply.header('x-kds-source', 'cloud').status(answer.status).send(answer.body);
    });
  }
}
