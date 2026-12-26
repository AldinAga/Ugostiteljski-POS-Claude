import { Inject, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { OnGatewayConnection, OnGatewayDisconnect, WebSocketGateway } from '@nestjs/websockets';
import type { IncomingMessage } from 'http';
import type { WebSocket } from 'ws';
import { AuthTokenService } from '../auth/auth-token.service';
import { RbacService } from '../auth/rbac.service';
import { SessionFreshnessService } from '../auth/session-freshness.service';
import { KdsService } from './kds.service';
import { LicenceStateService } from '../licence/licence-state.service';
import { KdsEventsService, KdsOrderReadyEvent } from './kds-events.service';
import { PROXY_IDENTITY_HEADER, ProxyIdentityService } from '../../common/auth';
import { GuestRequestsEventsService } from '../guest-requests/guest-requests-events.service';
import type { GuestRequestEvent } from '../guest-requests/guest-requests.types';
import type {
  AccessTokenPayload,
  KdsTerminalWsTicketPayload,
  WsTicketPayload,
} from '../auth/auth-token.service';
import { KDS_TERMINAL_PERMISSIONS } from '../../common/guards/permissions.decorator';
import { isKdsTerminalActive } from '../../common/auth/gateway-terminal-status';

const OPEN_STATE = 1;

/**
 * How long an upgraded-but-not-yet-authenticated socket is held before it is
 * closed with 1008.
 *
 * 5 seconds: both front-ends send the `auth` frame synchronously from their
 * WebSocket `onopen` handler (see apps/{pos,kds}-web/src/utils/wsAuth.ts —
 * `buildAuthMessage`), so the honest case costs one RTT plus a tick of main-
 * thread scheduling — tens of milliseconds on a healthy link, and still well
 * under a second on a bad mobile connection or a tab that was just restored
 * from background. 5s is roughly a 10x margin on that, while keeping the
 * window in which an anonymous socket can occupy a connection slot to a few
 * seconds. Overridable with `KDS_WS_AUTH_TIMEOUT_MS` (used by the e2e spec to
 * keep the timeout test fast).
 */
const DEFAULT_AUTH_TIMEOUT_MS = 5_000;

/**
 * Permission each client frame needs, matching the REST route it mirrors:
 * the board is GET /kds/board (kds.orders.view); "order ready" and guest
 * requests are POS-till streams, gated like GET /orders and GET /guest-requests
 * (orders.read). A frame type not listed here carries no subscription.
 */
const SUBSCRIPTION_PERMISSIONS: Record<string, string> = {
  'board:subscribe': 'kds.orders.view',
  'board:snapshot:request': 'kds.orders.view',
  'order-ready:subscribe': 'orders.read',
  'guest-requests:subscribe': 'orders.read',
};

/** How long a broadcast-time permission answer is trusted (see pushIfPermitted). */
const PERMISSION_CACHE_MS = 30_000;

/**
 * Who a socket is. An employee socket is identified by `employeeId` on the state and carries no
 * `principal` (the shape every existing employee state already has); a kitchen screen has no
 * employee and carries the terminal and the one location it is bound to. Read it through
 * `principalOf`, never by testing the fields separately.
 */
type SocketPrincipal =
  | { kind: 'employee'; employeeId: string }
  | { kind: 'kdsTerminal'; terminalId: string; locationId: string };

function principalOf(state: ClientState): SocketPrincipal {
  return state.principal ?? { kind: 'employee', employeeId: state.employeeId ?? '' };
}

function cacheKey(state: ClientState, permission: string): string {
  const principal = principalOf(state);
  const who =
    principal.kind === 'employee' ? principal.employeeId : `terminal:${principal.terminalId}`;
  // The session's issue time is part of the key: a socket whose session was ended must not write
  // its refusal over the answer of a fresh socket of the same employee, nor read its answer.
  return `${state.tenantId}:${who}:${state.tokenIat ?? ''}:${permission}`;
}

function resolveAuthTimeoutMs(): number {
  const raw = Number(process.env.KDS_WS_AUTH_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_AUTH_TIMEOUT_MS;
}

interface ClientState {
  tenantId: string;
  /** Set for an employee socket; absent for a kitchen screen (see SocketPrincipal). */
  employeeId?: string;
  /**
   * Issue time (seconds) of the access token or ws-ticket this socket authenticated with. Kept so
   * a re-check can tell the socket's session ended with a later PIN, role or deactivation change.
   * Absent for a kitchen screen (no employee) and for a token without an iat.
   */
  tokenIat?: number;
  /** Set only for a kitchen screen authenticated through its gateway. */
  principal?: Extract<SocketPrincipal, { kind: 'kdsTerminal' }>;
  locationId?: string;
  stationId?: string;
  /**
   * Set when a client subscribes to `order-ready:subscribe` — a POS terminal
   * wanting "order ready for pickup" notifications for its location, distinct
   * from (and independent of) the KDS station-board subscription above. A
   * single connection may hold both, though in practice a KDS screen only
   * ever sets `stationId` and a POS terminal only ever sets this.
   */
  orderReadyLocationId?: string;
  /**
   * Set by `guest-requests:subscribe` — a POS till that wants "guest calls the
   * waiter / asks for the bill" pushes for its location. Independent of the two
   * subscriptions above.
   */
  guestRequestsLocationId?: string;
  /**
   * True when the socket authenticated with a QR-guest session token (it carries
   * guestTableId). A guest is a real employee of the tenant, so without this flag
   * it could subscribe to every table's requests at the location.
   */
  isGuest: boolean;
}

/**
 * Real-time KDS board transport (FAZA 3 §67-70).
 *
 * Runs on the same HTTP server/port as the REST API (see main.ts —
 * `app.useWebSocketAdapter(new WsAdapter(app))`), at path `/ws/kds`, so
 * kds-web no longer has to point at a nonexistent standalone port.
 *
 * Protocol (plain JSON, matches kds-web's existing `{ type, payload }`
 * envelope — see apps/kds-web/src/hooks/useWebSocket.ts):
 *   client -> server: { type: 'board:subscribe', payload: { locationId, stationId } }
 *   client -> server: { type: 'board:snapshot:request' }
 *   server -> client: { type: 'board:sync', payload: <BoardResponse> }
 *
 * Slice 2 (Expo/POS ready notification, FAZA 3 §55-56) adds a second,
 * independent subscription on the SAME connection/path — reusing this
 * transport rather than standing up a separate gateway for pos-web, since a
 * POS terminal only needs one thing here (an occasional "order ready" ping),
 * not the full KDS board protocol:
 *   client -> server: { type: 'order-ready:subscribe', payload: { locationId } }
 *   server -> client: { type: 'order:ready', payload: { orderId, orderNumber, tableId, tableDisplayName, locationId } }
 *   client -> server: { type: 'guest-requests:subscribe', payload: { locationId } }   (staff only)
 *   server -> client: { type: 'guest-request:created' | 'guest-request:acknowledged', payload: <GuestRequestView> }
 *
 * Auth: TWO modes, both live simultaneously.
 *
 *   1. `query` (legacy, still the front-ends' default): handshake-time JWT as
 *      `?token=` on the upgrade URL. Verified in handleConnection exactly as
 *      before — a present-but-invalid token is still rejected immediately with
 *      1008, and a valid one is authenticated before the first frame.
 *   2. `message` (the migration target): the upgrade carries NO token, so the
 *      credential never lands in a proxy/load-balancer access log. The socket
 *      is accepted but held UNAUTHENTICATED: until it sends
 *      `{ type: 'auth', payload: { token } }` (the exact frame
 *      apps/{pos,kds}-web/src/utils/wsAuth.ts already emits today) every other
 *      message type is ignored, no state is kept, and nothing is ever sent to
 *      it. An invalid token closes 1008 immediately; no auth frame within
 *      DEFAULT_AUTH_TIMEOUT_MS closes 1008 too.
 *
 * The front-ends send the `auth` frame in BOTH modes, so an `auth` frame on an
 * already-authenticated (query-mode) socket is a deliberate no-op. Once both
 * front-ends flip `VITE_WS_AUTH_MODE=message`, mode 1 can be deleted.
 *
 * Either way there is no anonymous access to a tenant's KDS board: an
 * unauthenticated socket can neither subscribe nor receive broadcasts (it is
 * not in `clients`, which is what every broadcast iterates).
 * Every board lookup after that is additionally scoped
 * by the token's tenantId (never a client-supplied value), so a client can
 * never subscribe to, or receive broadcasts for, another tenant's station —
 * KdsService.getBoard() itself 404s if the station doesn't belong to that
 * tenant/location.
 */
@Injectable()
@WebSocketGateway({ path: '/ws/kds' })
export class KdsGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleInit {
  private readonly logger = new Logger(KdsGateway.name);
  /** Authenticated connections only — the set every broadcast iterates. */
  private readonly clients = new Map<WebSocket, ClientState>();
  /** Upgraded but not yet authenticated: socket -> its 1008 timeout handle. */
  private readonly pending = new Map<WebSocket, ReturnType<typeof setTimeout>>();
  /** Per-socket tail promise: incoming frames are processed strictly in order. */
  private readonly messageQueues = new Map<WebSocket, Promise<void>>();
  private readonly authTimeoutMs = resolveAuthTimeoutMs();
  /** tenant:employee:permission -> last RbacService answer and when it was read. */
  private readonly permissionCache = new Map<string, { allowed: boolean; at: number }>();

  constructor(
    private readonly authTokenService: AuthTokenService,
    private readonly kdsService: KdsService,
    private readonly kdsEvents: KdsEventsService,
    private readonly proxyIdentity: ProxyIdentityService,
    private readonly guestRequestEvents: GuestRequestsEventsService,
    private readonly rbacService: RbacService,
    // The WS path does not pass through LicenceGuard, so it asks the same source itself.
    private readonly licenceState: LicenceStateService,
    // Only a kitchen-screen socket needs it (to see a revocation); absent, such a socket is
    // refused every permission rather than trusted blindly.
    @Optional() @Inject('DRIZZLE_DB') private readonly db?: any,
    // The WS path does not pass through JwtAuthGuard either, so a staff access token is checked
    // here against the employee's last PIN, role or active-flag change.
    @Optional() private readonly sessions?: SessionFreshnessService
  ) {}

  /** True for a staff access token issued before the employee's last credential change. */
  private async isStaleStaffToken(decoded: AccessTokenPayload | null): Promise<boolean> {
    if (!decoded || decoded.guestTableId || !this.sessions) return false;
    return this.sessions.isStale(decoded.tenantId, decoded.employeeId, decoded.iat);
  }

  /**
   * What a socket of this tenant may be shown: the REST board is behind LicenceGuard, the
   * WebSocket is not, so the same rule is applied here. A genuine expiry keeps the board readable
   * but without the SLA claim (a write that also sends push/email); suspended, revoked and
   * never-licensed tenants get nothing. The service is required (not @Optional): a missing wiring must fail at start-up, never open the board.
   */
  private async boardAccess(tenantId: string): Promise<'full' | 'readonly' | 'denied'> {
    const licence = await this.licenceState.getForTenant(tenantId);
    if (licence.state === 'VALID' || licence.state === 'GRACE') return 'full';
    if (licence.state === 'EXPIRED' && licence.lapsedReadable === true) return 'readonly';
    return 'denied';
  }

  /**
   * The WS twin of PermissionGuard. A valid token (either mode) only proves who
   * the socket is; before this check any employee -- a waiter, a freshly hired
   * cashier -- could subscribe to the kitchen board or the tills' push streams.
   * Each subscription now needs the permission its REST counterpart needs, read
   * through the same RbacService, so a role that may GET /kds/board may also
   * watch it live and nobody else can. A refused subscribe is ignored exactly
   * like a malformed one: no state is recorded and nothing is sent.
   */
  private async permits(client: WebSocket, state: ClientState, type: string): Promise<boolean> {
    const permission = SUBSCRIPTION_PERMISSIONS[type];
    if (!permission) return true;
    const allowed = await this.checkPermission(state, permission, client);
    if (!allowed) this.logger.warn(`KDS WS ${type} refused: missing ${permission}`);
    return allowed;
  }

  /** Fresh RbacService answer, remembered for PERMISSION_CACHE_MS. */
  private async checkPermission(
    state: ClientState,
    permission: string,
    client?: WebSocket
  ): Promise<boolean> {
    const principal = principalOf(state);
    let allowed: boolean;
    if (principal.kind === 'kdsTerminal') {
      // A kitchen screen has no role to look up: it holds the fixed terminal set and nothing
      // else, the same list PermissionGuard applies to its REST calls. But it authenticated
      // once, with a ticket, so every re-check also asks whether the terminal and its gateway
      // are still active; one that is not has its socket closed, not merely muted.
      allowed =
        KDS_TERMINAL_PERMISSIONS.includes(permission) &&
        (await this.kdsTerminalStillActive(state, principal, client));
    } else if (
      state.tokenIat !== undefined &&
      !state.isGuest &&
      this.sessions &&
      (await this.sessions.isStale(state.tenantId, principal.employeeId, state.tokenIat))
    ) {
      // The PIN, role or active flag changed after this socket signed in: end it, not just mute it.
      this.logger.warn('KDS WS closed: session predates the last credential change');
      if (client) {
        this.clients.delete(client);
        client.close(1008, 'unauthorized');
      }
      allowed = false;
    } else {
      allowed = await this.rbacService.canAccess(state.tenantId, principal.employeeId, permission);
    }
    // Keys now carry the session issue time, so they multiply with every reconnect: bound the map.
    if (this.permissionCache.size >= 10_000) this.permissionCache.clear();
    this.permissionCache.set(cacheKey(state, permission), { allowed, at: Date.now() });
    return allowed;
  }

  private async kdsTerminalStillActive(
    state: ClientState,
    principal: Extract<SocketPrincipal, { kind: 'kdsTerminal' }>,
    client?: WebSocket
  ): Promise<boolean> {
    const active = this.db
      ? await isKdsTerminalActive(this.db, {
          tenantId: state.tenantId,
          terminalId: principal.terminalId,
          locationId: principal.locationId,
        })
      : false;
    if (!active && client) {
      this.logger.warn('KDS WS closed: kitchen terminal or its gateway is no longer active');
      this.clients.delete(client);
      client.close(1008, 'unauthorized');
    }
    return active;
  }

  /**
   * Broadcast-time re-check. A subscription is checked once, when it is made, but
   * a socket can stay open for a whole shift: without this, removing a role's
   * permission would not stop pushes until the socket reconnected. Each push is
   * re-authorized against a cached answer no older than PERMISSION_CACHE_MS, so
   * a revocation takes effect within that window without a database round trip
   * per push. A fresh cached answer sends synchronously; a stale one re-asks
   * RbacService first. A refusal also drops that subscription from the socket.
   */
  private pushIfPermitted(
    client: WebSocket,
    state: ClientState,
    permission: string,
    type: string,
    payload: unknown,
    onRefused: () => void
  ): void {
    const cached = this.permissionCache.get(cacheKey(state, permission));
    const deliver = (allowed: boolean) => {
      if (allowed) this.sendTo(client, type, payload);
      else onRefused();
    };
    if (cached && Date.now() - cached.at < PERMISSION_CACHE_MS) {
      deliver(cached.allowed);
      return;
    }
    void this.checkPermission(state, permission, client)
      .then(deliver)
      .catch((err) =>
        this.logger.warn(`KDS WS permission re-check failed: ${(err as Error)?.message ?? err}`)
      );
  }

  onModuleInit(): void {
    this.kdsEvents.onBoardChanged((event) => {
      void this.broadcastBoardChanged(event);
    });
    this.kdsEvents.onOrderReady((event) => {
      this.broadcastOrderReady(event);
    });
    this.guestRequestEvents.onCreated((event) => {
      this.broadcastGuestRequest('guest-request:created', event);
    });
    this.guestRequestEvents.onAcknowledged((event) => {
      this.broadcastGuestRequest('guest-request:acknowledged', event);
    });
  }

  async handleConnection(client: WebSocket, request: IncomingMessage): Promise<void> {
    const identityWasSupplied = request.headers[PROXY_IDENTITY_HEADER] !== undefined;
    const identityApp = this.proxyIdentity.identifyRequest(request as any);
    if (
      identityWasSupplied &&
      ((this.proxyIdentity.enforcementEnabled &&
        this.proxyIdentity.classifyRequest(request as any) !== 'tenant') ||
        (identityApp !== null && !this.proxyIdentity.hasExpectedOrigin(request as any, true)))
    ) {
      this.logger.warn('KDS WS handshake rejected: proxy identity is not a tenant app');
      client.close(1008, 'unauthorized');
      return;
    }

    const token = this.extractToken(request);

    if (token) {
      // Legacy `query` mode — unchanged: a token on the URL is verified at
      // handshake time and a bad one is rejected right here, before any frame.
      const access = this.authTokenService.verifyAccessToken(token);
      if (await this.isStaleStaffToken(access)) {
        this.logger.warn('KDS WS handshake rejected: token predates the last credential change');
        client.close(1008, 'unauthorized');
        return;
      }
      const decoded = access ?? (await this.authTokenService.verifyWsTicket(token));
      if (!decoded) {
        this.logger.warn('KDS WS handshake rejected: invalid token');
        client.close(1008, 'unauthorized');
        return;
      }
      this.clients.set(client, this.stateFor(decoded));
    } else {
      // `message` mode — no credential on the URL. Hold the socket
      // unauthenticated until the `auth` frame arrives, or close it 1008.
      this.pending.set(
        client,
        setTimeout(() => {
          this.logger.warn('KDS WS closed: no auth frame within the auth timeout');
          this.pending.delete(client);
          client.close(1008, 'unauthorized');
        }, this.authTimeoutMs)
      );
    }

    client.on('message', (raw: Buffer | string) => {
      this.enqueueMessage(client, raw);
    });
  }

  handleDisconnect(client: WebSocket): void {
    this.clients.delete(client);
    this.clearPending(client);
    this.messageQueues.delete(client);
  }

  private clearPending(client: WebSocket): void {
    const timer = this.pending.get(client);
    if (timer) clearTimeout(timer);
    this.pending.delete(client);
  }

  /** Number of currently-tracked connections (used by tests/health checks). */
  get clientCount(): number {
    return this.clients.size;
  }

  private extractToken(request: IncomingMessage): string | null {
    try {
      const url = new URL(request.url ?? '', 'ws://localhost');
      const fromQuery = url.searchParams.get('token');
      if (fromQuery) return fromQuery;
    } catch {
      /* malformed URL -> no token */
    }
    return null;
  }

  private enqueueMessage(client: WebSocket, raw: Buffer | string): void {
    // ws emits message callbacks without awaiting returned promises. Chaining
    // each frame behind the previous one prevents an immediate subscribe from
    // overtaking the Redis-backed auth-ticket verification that precedes it.
    const previous = this.messageQueues.get(client) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(() => this.onMessage(client, raw));
    this.messageQueues.set(client, current);
    void current
      .catch((error) => {
        this.logger.warn(`KDS message processing failed: ${(error as Error)?.message ?? error}`);
      })
      .finally(() => {
        if (this.messageQueues.get(client) === current) this.messageQueues.delete(client);
      });
  }

  private async onMessage(client: WebSocket, raw: Buffer | string): Promise<void> {
    let msg: { type?: string; payload?: unknown };
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    const state = this.clients.get(client);

    if (!state) {
      // Unauthenticated socket: the ONLY frame it can act on is `auth`.
      // Everything else is dropped silently — no subscription is recorded, no
      // snapshot is sent, and the auth timeout keeps running.
      if (!this.pending.has(client)) return;
      if (msg.type !== 'auth') return;

      const payload = (msg.payload ?? {}) as { token?: unknown };
      const access =
        typeof payload.token === 'string'
          ? this.authTokenService.verifyAccessToken(payload.token)
          : null;
      if (await this.isStaleStaffToken(access)) {
        this.logger.warn('KDS WS closed: token predates the last credential change');
        this.clearPending(client);
        client.close(1008, 'unauthorized');
        return;
      }
      const decoded =
        access ??
        (typeof payload.token === 'string'
          ? await this.authTokenService.verifyWsTicket(payload.token)
          : null);
      if (!decoded) {
        this.logger.warn('KDS WS closed: invalid token in auth frame');
        this.clearPending(client);
        client.close(1008, 'unauthorized');
        return;
      }

      // The auth timeout or disconnect may have won while Redis verification
      // was in flight. Never resurrect a socket after its pending state ended.
      if (!this.pending.has(client)) return;

      this.clearPending(client);
      this.clients.set(client, this.stateFor(decoded));
      return;
    }

    // Already authenticated. Both front-ends send the `auth` frame in `query`
    // mode too, so it is an intentional no-op rather than an error.
    if (msg.type === 'auth') return;

    // Deny-by-default for QR-guest sockets, the WS twin of GuestTokenGuard:
    // guest-web opens no socket, and every subscription below would otherwise
    // hand a guest other tables' orders (board) or "order ready" pushes.
    if (state.isGuest) return;

    if (typeof msg.type !== 'string' || !(await this.permits(client, state, msg.type))) return;

    if (msg.type === 'board:subscribe') {
      const payload = (msg.payload ?? {}) as { locationId?: unknown; stationId?: unknown };
      if (typeof payload.locationId !== 'string' || typeof payload.stationId !== 'string') return;
      // A kitchen screen watches its own location's boards and no other: a location id from the
      // frame is a request, and a request for another location is ignored like a malformed one.
      if (state.principal && payload.locationId !== state.principal.locationId) return;
      state.locationId = payload.locationId;
      state.stationId = payload.stationId;
      await this.sendSnapshot(client, state);
      return;
    }

    if (msg.type === 'board:snapshot:request') {
      await this.sendSnapshot(client, state);
      return;
    }

    if (msg.type === 'order-ready:subscribe') {
      const payload = (msg.payload ?? {}) as { locationId?: unknown };
      if (typeof payload.locationId !== 'string') return;
      state.orderReadyLocationId = payload.locationId;
      return;
    }

    if (msg.type === 'guest-requests:subscribe') {
      // Staff only. The locationId is client-chosen, but broadcasts also match on
      // the token's tenantId, so naming another tenant's location yields nothing.
      // (Guest sockets were already refused above.)
      const payload = (msg.payload ?? {}) as { locationId?: unknown };
      if (typeof payload.locationId !== 'string') return;
      state.guestRequestsLocationId = payload.locationId;
    }
  }

  private async sendSnapshot(client: WebSocket, state: ClientState): Promise<void> {
    if (!state.locationId || !state.stationId) return;
    try {
      const access = await this.boardAccess(state.tenantId);
      if (access === 'denied') {
        this.logger.warn('KDS snapshot refused: the licence does not allow reading the board');
        return;
      }
      const board = await this.kdsService.getBoard({
        locationId: state.locationId,
        stationId: state.stationId,
        tenantId: state.tenantId,
        ...(access === 'readonly' ? { readOnly: true } : {}),
      });
      this.sendTo(client, 'board:sync', board);
    } catch (err) {
      // Includes the tenant-isolation case: getBoard 404s if the station
      // doesn't belong to this client's tenant/location — no snapshot leaks.
      this.logger.warn(`KDS snapshot dispatch failed: ${(err as Error)?.message ?? err}`);
    }
  }

  private stateFor(
    decoded: AccessTokenPayload | WsTicketPayload | KdsTerminalWsTicketPayload
  ): ClientState {
    if ('kdsTerminal' in decoded) {
      return {
        tenantId: decoded.tenantId,
        principal: {
          kind: 'kdsTerminal',
          terminalId: decoded.kdsTerminal.terminalId,
          locationId: decoded.kdsTerminal.locationId,
        },
        isGuest: false,
      };
    }
    return {
      tenantId: decoded.tenantId,
      employeeId: decoded.employeeId,
      ...('iat' in decoded && typeof decoded.iat === 'number' ? { tokenIat: decoded.iat } : {}),
      isGuest: 'guestTableId' in decoded && typeof decoded.guestTableId === 'string',
    };
  }

  private sendTo(client: WebSocket, type: string, payload: unknown): void {
    if (client.readyState === OPEN_STATE) {
      client.send(JSON.stringify({ type, payload }));
    }
  }

  /**
   * Push a fresh board snapshot to every client subscribed to the affected
   * tenant + location + station. Reuses KdsService.getBoard — the exact same
   * query the REST `GET /kds/board` endpoint uses — rather than tracking
   * deltas, so a client that missed events while disconnected still recovers
   * to the authoritative state on its next snapshot (FAZA 3 §68-69).
   */
  async broadcastBoardChanged(event: {
    tenantId: string;
    locationId: string;
    stationId: string;
  }): Promise<void> {
    const targets = Array.from(this.clients.entries()).filter(([, state]) => {
      return (
        state.tenantId === event.tenantId &&
        state.locationId === event.locationId &&
        state.stationId === event.stationId
      );
    });
    if (targets.length === 0) return;

    let board: unknown;
    try {
      const access = await this.boardAccess(event.tenantId);
      if (access === 'denied') return;
      board = await this.kdsService.getBoard({
        locationId: event.locationId,
        stationId: event.stationId,
        tenantId: event.tenantId,
        ...(access === 'readonly' ? { readOnly: true } : {}),
      });
    } catch (err) {
      this.logger.warn(`KDS broadcast getBoard failed: ${(err as Error)?.message ?? err}`);
      return;
    }

    for (const [client, state] of targets) {
      this.pushIfPermitted(client, state, 'kds.orders.view', 'board:sync', board, () => {
        state.locationId = undefined;
        state.stationId = undefined;
      });
    }
  }

  /**
   * Push `order:ready` to every client subscribed (via
   * `order-ready:subscribe`) to the affected tenant + location — typically
   * POS terminals, not KDS station boards (those two subscriptions on a
   * connection are independent; see `ClientState.orderReadyLocationId`).
   * Synchronous/best-effort like `broadcastBoardChanged`: `KdsService` already
   * calls this fire-and-forget after its own transaction has committed.
   */
  broadcastOrderReady(event: KdsOrderReadyEvent): void {
    const targets = Array.from(this.clients.entries()).filter(([, state]) => {
      return state.tenantId === event.tenantId && state.orderReadyLocationId === event.locationId;
    });
    if (targets.length === 0) return;

    const payload = {
      orderId: event.orderId,
      orderNumber: event.orderNumber,
      locationId: event.locationId,
      tableId: event.tableId,
      tableDisplayName: event.tableDisplayName,
    };
    for (const [client, state] of targets) {
      this.pushIfPermitted(client, state, 'orders.read', 'order:ready', payload, () => {
        state.orderReadyLocationId = undefined;
      });
    }
  }

  /**
   * Push a guest request change to every staff socket subscribed to its tenant +
   * location. Best-effort like broadcastOrderReady. pos-web also re-reads
   * GET /guest-requests every 15 s, so a push lost to a dropped socket is
   * recovered within that interval.
   */
  broadcastGuestRequest(
    type: 'guest-request:created' | 'guest-request:acknowledged',
    event: GuestRequestEvent
  ): void {
    for (const [client, state] of this.clients.entries()) {
      if (
        !state.isGuest &&
        state.tenantId === event.tenantId &&
        state.guestRequestsLocationId === event.request.locationId
      ) {
        this.pushIfPermitted(client, state, 'orders.read', type, event.request, () => {
          state.guestRequestsLocationId = undefined;
        });
      }
    }
  }
}
