import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { OnGatewayConnection, OnGatewayDisconnect, WebSocketGateway } from '@nestjs/websockets';
import type { IncomingMessage } from 'http';
import type { WebSocket } from 'ws';
import { AuthTokenService } from '../auth/auth-token.service';
import { KdsService } from './kds.service';
import { KdsEventsService, KdsOrderReadyEvent } from './kds-events.service';

const OPEN_STATE = 1;

interface ClientState {
  tenantId: string;
  employeeId: string;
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
 *
 * Auth: handshake-time JWT required as `?token=` query param (the same
 * access token used for REST calls). Connections without a valid token are
 * closed immediately (policy violation, code 1008) — no anonymous access to
 * a tenant's KDS board. Every board lookup after that is additionally scoped
 * by the token's tenantId (never a client-supplied value), so a client can
 * never subscribe to, or receive broadcasts for, another tenant's station —
 * KdsService.getBoard() itself 404s if the station doesn't belong to that
 * tenant/location.
 */
@Injectable()
@WebSocketGateway({ path: '/ws/kds' })
export class KdsGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleInit {
  private readonly logger = new Logger(KdsGateway.name);
  private readonly clients = new Map<WebSocket, ClientState>();

  constructor(
    private readonly authTokenService: AuthTokenService,
    private readonly kdsService: KdsService,
    private readonly kdsEvents: KdsEventsService,
  ) {}

  onModuleInit(): void {
    this.kdsEvents.onBoardChanged((event) => {
      void this.broadcastBoardChanged(event);
    });
    this.kdsEvents.onOrderReady((event) => {
      this.broadcastOrderReady(event);
    });
  }

  handleConnection(client: WebSocket, request: IncomingMessage): void {
    const token = this.extractToken(request);
    const decoded = token ? this.authTokenService.verifyAccessToken(token) : null;
    if (!decoded) {
      this.logger.warn('KDS WS handshake rejected: missing or invalid token');
      client.close(1008, 'unauthorized');
      return;
    }

    this.clients.set(client, { tenantId: decoded.tenantId, employeeId: decoded.employeeId });
    client.on('message', (raw: Buffer | string) => {
      void this.onMessage(client, raw);
    });
  }

  handleDisconnect(client: WebSocket): void {
    this.clients.delete(client);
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

  private async onMessage(client: WebSocket, raw: Buffer | string): Promise<void> {
    const state = this.clients.get(client);
    if (!state) return;

    let msg: { type?: string; payload?: unknown };
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'board:subscribe') {
      const payload = (msg.payload ?? {}) as { locationId?: unknown; stationId?: unknown };
      if (typeof payload.locationId !== 'string' || typeof payload.stationId !== 'string') return;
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
    }
  }

  private async sendSnapshot(client: WebSocket, state: ClientState): Promise<void> {
    if (!state.locationId || !state.stationId) return;
    try {
      const board = await this.kdsService.getBoard({
        locationId: state.locationId,
        stationId: state.stationId,
        tenantId: state.tenantId,
      });
      this.sendTo(client, 'board:sync', board);
    } catch (err) {
      // Includes the tenant-isolation case: getBoard 404s if the station
      // doesn't belong to this client's tenant/location — no snapshot leaks.
      this.logger.warn(`KDS snapshot dispatch failed: ${(err as Error)?.message ?? err}`);
    }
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
  async broadcastBoardChanged(event: { tenantId: string; locationId: string; stationId: string }): Promise<void> {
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
      board = await this.kdsService.getBoard({
        locationId: event.locationId,
        stationId: event.stationId,
        tenantId: event.tenantId,
      });
    } catch (err) {
      this.logger.warn(`KDS broadcast getBoard failed: ${(err as Error)?.message ?? err}`);
      return;
    }

    for (const [client] of targets) {
      this.sendTo(client, 'board:sync', board);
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
    for (const [client] of targets) {
      this.sendTo(client, 'order:ready', payload);
    }
  }
}
