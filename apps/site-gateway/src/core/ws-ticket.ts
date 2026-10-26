/**
 * Single-use tickets for the kitchen screen's WebSocket.
 *
 * WHY: a browser cannot put `x-device-id` / `x-device-credential` on a WebSocket handshake, and
 * the default-deny hook (core/device-auth.ts) needs them. So the kitchen app first asks over
 * ordinary HTTP, with its credential headers, for a ticket, and presents only that ticket in the
 * socket URL. The long-lived credential therefore never appears in a URL, a proxy log or the
 * browser history; a ticket that does leak is useless after one use or 30 seconds.
 *
 * Tickets live in this process's memory only. A gateway restart drops them, and the screen simply
 * asks for a fresh one before every (re)connect, so nothing needs to be persisted.
 */

import * as crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';

export const WS_TICKET_TTL_MS = 30_000;
/** A hard ceiling so a terminal looping on the route cannot grow the map without bound. */
const MAX_OUTSTANDING = 1000;

interface TicketEntry {
  deviceId: string;
  expiresAt: number;
}

export class WsTicketStore {
  private readonly tickets = new Map<string, TicketEntry>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs: number = WS_TICKET_TTL_MS
  ) {}

  issue(deviceId: string): string {
    this.prune();
    if (this.tickets.size >= MAX_OUTSTANDING) {
      // Drop the oldest: Map iterates in insertion order, so the first key is the oldest ticket.
      const oldest = this.tickets.keys().next().value;
      if (oldest !== undefined) this.tickets.delete(oldest);
    }
    const ticket = crypto.randomBytes(32).toString('hex');
    this.tickets.set(ticket, { deviceId, expiresAt: this.now() + this.ttlMs });
    return ticket;
  }

  /**
   * Removes the ticket and returns its terminal, or null. The delete happens in the same
   * synchronous step as the lookup, so two upgrades racing on one ticket cannot both win.
   */
  consume(ticket: string): string | null {
    const entry = this.tickets.get(ticket);
    if (!entry) return null;
    this.tickets.delete(ticket);
    return entry.expiresAt > this.now() ? entry.deviceId : null;
  }

  private prune(): void {
    const now = this.now();
    for (const [ticket, entry] of this.tickets) {
      if (entry.expiresAt <= now) this.tickets.delete(ticket);
    }
  }
}

/** `POST /api/ws-ticket`. Authenticated by the default-deny hook; only kitchen terminals get one. */
export function registerWsTicketRoute(gateway: FastifyInstance, store: WsTicketStore): void {
  gateway.post('/api/ws-ticket', async (request, reply) => {
    const device = request.device;
    if (!device) {
      // Unreachable through the hook; fail closed rather than mint for nobody.
      return reply.status(401).send({
        error: {
          code: 'DEVICE_UNAUTHORIZED',
          message: 'Valid X-Device-ID and X-Device-Credential headers are required',
        },
      });
    }
    if (device.deviceType !== 'kds') {
      return reply.status(403).send({
        error: {
          code: 'WS_TICKET_KDS_ONLY',
          message: 'Samo kuhinjski ekran može da otvori ovu vezu.',
        },
      });
    }
    return reply.send({
      ticket: store.issue(device.id),
      expiresInSeconds: WS_TICKET_TTL_MS / 1000,
    });
  });
}
