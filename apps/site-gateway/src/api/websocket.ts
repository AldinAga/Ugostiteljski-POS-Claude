import { randomUUID } from 'crypto';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import type { Logger } from '../core/logger.js';
import type { DevicePairingService } from '../components/device-pairing.js';

interface WebSocketClient {
  socket: WebSocket;
  subscriptions: Set<string>;
}

const clients = new Map<WebSocket, WebSocketClient>();

export function setupWebSocket(
  gateway: FastifyInstance,
  logger: Logger,
  devicePairing?: DevicePairingService
): void {
  gateway.register(async function (fastify) {
    fastify.get('/ws', { websocket: true }, (connection: any, req: any) => {
      const socket = connection.socket as WebSocket;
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
          handleWebSocketMessage(client, message, logger, devicePairing);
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

function handleWebSocketMessage(
  client: WebSocketClient,
  message: any,
  logger: Logger,
  devicePairing?: DevicePairingService
): void {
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

    case 'pairing:generate':
      if (devicePairing) {
        (async () => {
          try {
            const deviceType = payload?.deviceType ?? 'pos';
            const name = payload?.name;
            const code = await devicePairing.generatePairingCode(deviceType, name);
            client.socket.send(
              JSON.stringify({
                type: 'pairing:generated',
                code: code.code,
                expiresAt: code.expiresAt,
                deviceType: code.deviceType,
              })
            );
          } catch (error) {
            logger.error({ err: error }, 'Failed to generate pairing code');
            client.socket.send(
              JSON.stringify({
                type: 'error',
                error: 'Failed to generate pairing code',
              })
            );
          }
        })();
      } else {
        client.socket.send(
          JSON.stringify({
            type: 'error',
            error: 'Pairing service not available',
          })
        );
      }
      break;

    case 'pairing:verify':
      if (devicePairing) {
        (async () => {
          try {
            const code = payload?.code;
            const name = payload?.name;
            if (!code) {
              client.socket.send(
                JSON.stringify({
                  type: 'error',
                  error: 'Pairing code required',
                })
              );
              return;
            }
            const result = await devicePairing.verifyPairingCode(code, name);
            if (!result.success) {
              client.socket.send(
                JSON.stringify({
                  type: 'pairing:failed',
                  error: result.error,
                })
              );
            } else {
              client.socket.send(
                JSON.stringify({
                  type: 'pairing:verified',
                  device: result.device,
                })
              );
            }
          } catch (error) {
            logger.error({ err: error }, 'Failed to verify pairing code');
            client.socket.send(
              JSON.stringify({
                type: 'error',
                error: 'Failed to verify pairing code',
              })
            );
          }
        })();
      } else {
        client.socket.send(
          JSON.stringify({
            type: 'error',
            error: 'Pairing service not available',
          })
        );
      }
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
