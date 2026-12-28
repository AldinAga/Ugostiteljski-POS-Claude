import { randomUUID } from 'crypto';
import type { FastifyInstance } from 'fastify';
import websocketPlugin from '@fastify/websocket';
import type { WebSocket } from 'ws';
import type { Logger } from '../core/logger.js';
import { registerKdsLocalSocket, type KdsLocalSocketDeps } from './kds-local-socket.js';

interface WebSocketClient {
  socket: WebSocket;
  subscriptions: Set<string>;
}

const clients = new Map<WebSocket, WebSocketClient>();

/**
 * The gateway's own `/ws` endpoint, with @fastify/websocket confined to its own encapsulated
 * scope.
 *
 * WHY THE SCOPE: @fastify/websocket installs an `onRoute` hook that rewraps the handler of EVERY
 * route registered after it in its context. On an upgrade request a wrapped route that was not
 * declared `websocket: true` is answered by its `noHandle`, which accepts the upgrade and then
 * calls `socket.close()` -- a clean close with no status code (1005 at the browser). Registered
 * at the root (as main.ts used to), it wrapped the cloud proxy's `/ws/kds` routes too, so every
 * kitchen screen got "open" and then 1005 a few ms later, and the proxy never dialled the cloud.
 * Inside this scope it only sees `/ws`; @fastify/http-proxy runs its own upgrade path for
 * `/ws/kds`.
 */
export async function registerLocalWebSocket(
  gateway: FastifyInstance,
  logger: Logger,
  kdsLocal?: Omit<KdsLocalSocketDeps, 'logger'>
): Promise<void> {
  await gateway.register(async (scope) => {
    await scope.register(websocketPlugin, { options: { maxPayload: 1048576 } });
    setupWebSocket(scope, logger);
    // The kitchen screen's socket without the cloud (T-044), in this same scope: a second copy of
    // the plugin elsewhere would have to be confined by hand against the proxy's /ws/kds routes.
    if (kdsLocal) registerKdsLocalSocket(scope, { ...kdsLocal, logger });
  });
}

export function setupWebSocket(gateway: FastifyInstance, logger: Logger): void {
  gateway.register(async function (fastify) {
    // @fastify/websocket v9+ hands the handler the raw `ws` socket directly as the first
    // argument (not a `{ socket }` wrapper, which was the shape in v7-era `fastify-websocket`).
    // Wrapping in `.socket` here was stale and made every /ws connection error out and get
    // dropped immediately after the upgrade -- silently, since nothing in this codebase calls
    // this endpoint (see the pairing-removal doc comment below), so it went unnoticed.
    fastify.get('/ws', { websocket: true }, (socket: WebSocket, req: any) => {
      const correlationId = (req.headers['x-correlation-id'] as string) || randomUUID();

      logger.info({ correlationId }, 'WebSocket client connected');

      const client: WebSocketClient = {
        socket,
        subscriptions: new Set(),
      };
      clients.set(socket, client);

      socket.on('message', (data) => {
        try {
          const message = JSON.parse(data.toString());
          handleWebSocketMessage(client, message, logger);
        } catch (error) {
          logger.error({ err: error }, 'Failed to parse WebSocket message');
          socket.send(
            JSON.stringify({
              type: 'error',
              error: 'Invalid message format',
            })
          );
        }
      });

      socket.on('close', () => {
        clients.delete(socket);
        logger.info({ correlationId }, 'WebSocket client disconnected');
      });

      socket.on('error', (error) => {
        logger.error({ err: error, correlationId }, 'WebSocket error');
        clients.delete(socket);
      });

      // Send connection acknowledgment
      socket.send(
        JSON.stringify({
          type: 'connected',
          correlationId,
        })
      );
    });
  });
}

/**
 * `pairing:generate` / `pairing:verify` message types used to be handled here too, as a second,
 * full reimplementation of the HTTP pairing endpoints (api/routes.ts) reachable over this
 * socket. No POS/KDS/mobile client has ever sent them (pairing went exclusively through the
 * HTTP routes, which have since been replaced by approval requests), and the duplicate
 * had neither of the two controls the HTTP route was deliberately given:
 *   - `pairing:generate` skipped the admin-token-or-paired-device gate in
 *     core/device-auth.ts's ADMIN_TOKEN_ROUTES.
 *   - `pairing:verify` skipped PairingAttemptLimiter entirely, so the 6-digit/5-minute-TTL code
 *     that route's own comment calls "otherwise enumerable ... in minutes on a LAN" had no rate
 *     limit here at all -- an already-paired (e.g. compromised) terminal could brute-force a
 *     pairing code in flight for a DIFFERENT, legitimate new terminal and steal its credential.
 * Removed rather than re-plumbed with the same gate/limiter: nothing depends on this transport
 * carrying pairing, and one implementation of a security-sensitive flow is the one that can't
 * drift out of sync with its own protections.
 */
function handleWebSocketMessage(client: WebSocketClient, message: any, logger: Logger): void {
  const { type, payload } = message;

  switch (type) {
    case 'subscribe':
      if (payload?.channel) {
        client.subscriptions.add(payload.channel);
        logger.debug({ channel: payload.channel }, 'Client subscribed to channel');
        client.socket.send(
          JSON.stringify({
            type: 'subscribed',
            channel: payload.channel,
          })
        );
      }
      break;

    case 'unsubscribe':
      if (payload?.channel) {
        client.subscriptions.delete(payload.channel);
        logger.debug({ channel: payload.channel }, 'Client unsubscribed from channel');
        client.socket.send(
          JSON.stringify({
            type: 'unsubscribed',
            channel: payload.channel,
          })
        );
      }
      break;

    case 'ping':
      client.socket.send(JSON.stringify({ type: 'pong' }));
      break;

    default:
      logger.warn({ type }, 'Unknown WebSocket message type');
      client.socket.send(
        JSON.stringify({
          type: 'error',
          error: `Unknown message type: ${type}`,
        })
      );
  }
}

// Broadcast to all connected clients subscribed to a channel
export function broadcast(channel: string, message: any): void {
  const payload = JSON.stringify({
    type: 'broadcast',
    channel,
    data: message,
    timestamp: new Date().toISOString(),
  });

  for (const client of clients.values()) {
    if (client.subscriptions.has(channel)) {
      client.socket.send(payload);
    }
  }
}

// Broadcast pairing events
export function broadcastPairingEvent(
  event: 'generated' | 'verified' | 'removed',
  data: any
): void {
  broadcast(`pairing:${event}`, data);
}
