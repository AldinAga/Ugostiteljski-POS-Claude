import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import type { HardLockState } from '../components/hard-lock.js';
import { judgeKdsLicence } from '../components/kds/kds-licence-gate.js';
import type { KdsChangeWatcher } from '../components/kds/kds-change-watcher.js';
import type { KdsScope } from '../components/kds/local-kds.service.js';
import type { AuthenticatedDevice } from '../core/device-auth.js';
import type { Logger } from '../core/logger.js';
import { judgeOrigin, type TerminalLinkRefusal } from './cloud-proxy.js';
import type { LocalBoardFn } from './kds-local-routes.js';

/**
 * The kitchen screen's WebSocket when the cloud is not there (T-044): /ws/kds-local.
 *
 * The cloud socket (/ws/kds, proxied) needs a ticket from the cloud, so without the cloud a
 * kitchen screen got no socket at all and fell back to polling the local board every 3 s. This
 * one is served by the gateway from its own data, authenticated by the gateway's single-use ticket
 * only (core/device-auth.ts), with the tenant and location taken from the device that ticket was
 * issued to, never from a frame.
 *
 * Frames (same names as the cloud socket, so the screen's existing handlers apply):
 *   client -> {type:'auth', ...}              received and ignored: the ticket already did it
 *   client -> {type:'board:subscribe', payload:{locationId, stationId}}
 *   client -> {type:'board:snapshot:request'}  a fresh board:sync for the current subscription
 *   server -> {type:'board:sync', payload}     the body GET /api/backend/kds/board would answer
 *   server -> {type:'order:updated', payload:{orderId}}   a local change; the screen re-reads
 * Closes: 4400 malformed, 4403 a foreign Origin, the screen's location is not the frame's (or the
 * cloud refused this screen, or the REST routes would refuse the terminal: gateway revoked,
 * terminal pending or never linked; the reason is the REST code), 4423 the licence refuses the kitchen, 4429 too many sockets for the device, 1009 a
 * frame over 4 KB, 1013 the local kitchen routes are not up (an unpaired gateway).
 */

export interface KdsLocalSocketDeps {
  logger: Logger;
  /** Set by the local kitchen routes once they are registered; absent until then. */
  boardSource: { build: LocalBoardFn | null };
  getLicenceState: () => Promise<Pick<HardLockState, 'isLocked' | 'reasonCode' | 'plainExpiry'>>;
  watcher: KdsChangeWatcher;
  /** The gateway's extra accepted hostnames (GATEWAY_HOSTNAMES), as for the proxied routes. */
  allowedHostnames?: string[];
  /**
   * The REST routes' verdict on this terminal (api/cloud-proxy.ts judgeTerminalLink): a revoked
   * gateway, a pending or never-linked terminal get no socket, and one that turns so while open
   * is closed. Required, so a caller cannot forget it.
   */
  /**
   * The device as the database has it NOW (DeviceAuthService.authenticateById): null once it was
   * unpaired (DELETE /api/pairing/devices/:id), so a screen revoked while its socket is open is
   * closed on the next push or ping instead of keeping the snapshot taken at the upgrade.
   */
  currentDevice: (deviceId: string) => AuthenticatedDevice | null;
  checkTerminalLink: (device: FastifyRequest['device']) => TerminalLinkRefusal | null;
  maxPerDevice?: number;
  pingMs?: number;
}

const MAX_FRAME_BYTES = 4096;
const MAX_STATION_ID_LENGTH = 64;
/** More changed orders than this in one round are sent as one fresh board instead. */
const MAX_UPDATED_PER_ROUND = 20;

function localScope(request: FastifyRequest): KdsScope | null {
  const device = request.device;
  if (!device || !device.locationId) return null;
  return { tenantId: device.tenantId, locationId: device.locationId, deviceId: device.id };
}

export function registerKdsLocalSocket(fastify: FastifyInstance, deps: KdsLocalSocketDeps): void {
  const open = new Map<string, number>();

  fastify.get(
    '/ws/kds-local',
    { websocket: true },
    (socket: WebSocket, request: FastifyRequest) => {
      const maxPerDevice = deps.maxPerDevice ?? 8;
      const pingMs = deps.pingMs ?? 25_000;
      // Trimmed and lower-cased as the proxy does: a list written "a.lan, b.lan" must still match.
      const allowedHostnames = (deps.allowedHostnames ?? []).map((h) => h.trim().toLowerCase());
      // A page on another origin must not drive a kitchen socket: same rule as the proxied routes.
      if (
        judgeOrigin(
          request.method,
          request.headers.host,
          request.headers.origin,
          allowedHostnames
        ) !== 'ok'
      ) {
        socket.close(4403, 'origin');
        return;
      }
      const linkRefusal = deps.checkTerminalLink(request.device);
      if (linkRefusal) {
        // 4403 as every refusal of this screen; the reason carries the REST code the screen knows.
        socket.close(4403, linkRefusal.code);
        return;
      }
      const kds = localScope(request);
      if (!kds) {
        socket.close(4403, 'no location');
        return;
      }
      if ((open.get(kds.deviceId) ?? 0) >= maxPerDevice) {
        socket.close(4429, 'too many sockets');
        return;
      }
      open.set(kds.deviceId, (open.get(kds.deviceId) ?? 0) + 1);

      let station: string | undefined;
      let subscribed = false;
      let stopWatching: (() => void) | null = null;
      let closed = false;
      let alive = true;

      const send = (frame: unknown) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame));
      };
      const closeWith = (code: number, reason: string) => {
        if (!closed) socket.close(code, reason);
      };

      /** The licence verdict for a kitchen read; false after closing the socket on a refusal. */
      const licenceAllows = async (): Promise<'expired' | null | false> => {
        // The REST routes refuse a revoked or unlinked terminal on every call; so does the socket.
        const fresh = deps.currentDevice(kds.deviceId);
        if (
          !fresh ||
          fresh.tenantId !== kds.tenantId ||
          (fresh.locationId ?? null) !== kds.locationId
        ) {
          // Unpaired, or moved to another place, since the upgrade: this socket is no longer its.
          closeWith(4403, 'revoked');
          return false;
        }
        const refusal = deps.checkTerminalLink(fresh);
        if (refusal) {
          closeWith(4403, refusal.code);
          return false;
        }
        const verdict = judgeKdsLicence(await deps.getLicenceState(), { kind: 'read' });
        if (!verdict.allow) {
          closeWith(4423, 'licence');
          return false;
        }
        return verdict.licenceLock;
      };

      const sendBoard = async () => {
        if (!subscribed || closed) return;
        const lock = await licenceAllows();
        if (lock === false || closed) return;
        const build = deps.boardSource.build;
        if (!build) {
          closeWith(1013, 'board not ready');
          return;
        }
        const result = build(kds, station, lock);
        if (result.kind === 'refused') {
          closeWith(4403, 'refused');
          return;
        }
        send({ type: 'board:sync', payload: result.body });
      };

      const onChanged = (orderIds: string[]) => {
        if (closed || !subscribed) return;
        void (async () => {
          const lock = await licenceAllows();
          if (lock === false || closed) return;
          if (orderIds.length > MAX_UPDATED_PER_ROUND) {
            await sendBoard();
            return;
          }
          for (const orderId of orderIds) send({ type: 'order:updated', payload: { orderId } });
        })().catch((error) => deps.logger.error({ err: error }, 'Local KDS socket push failed'));
      };

      socket.on('pong', () => {
        alive = true;
      });
      socket.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
        alive = true;
        const size = Array.isArray(data)
          ? data.reduce((sum, b) => sum + b.length, 0)
          : (data as Buffer).byteLength;
        if (size > MAX_FRAME_BYTES) {
          closeWith(1009, 'frame too large');
          return;
        }
        let frame: { type?: unknown; payload?: unknown };
        try {
          frame = JSON.parse(data.toString());
        } catch {
          closeWith(4400, 'malformed');
          return;
        }
        if (!frame || typeof frame !== 'object' || typeof frame.type !== 'string') {
          closeWith(4400, 'malformed');
          return;
        }
        if (frame.type === 'board:subscribe') {
          const payload = (frame.payload ?? {}) as { locationId?: unknown; stationId?: unknown };
          if (payload.locationId !== kds.locationId) {
            closeWith(4403, 'location');
            return;
          }
          const requested = payload.stationId;
          if (
            requested !== undefined &&
            (typeof requested !== 'string' || requested.length > MAX_STATION_ID_LENGTH)
          ) {
            closeWith(4400, 'station');
            return;
          }
          station = requested || undefined;
          subscribed = true;
          if (!stopWatching) {
            stopWatching = deps.watcher.watch(
              { tenantId: kds.tenantId, locationId: kds.locationId },
              onChanged
            );
          }
          void sendBoard().catch((error) =>
            deps.logger.error({ err: error }, 'Local KDS socket snapshot failed')
          );
        } else if (frame.type === 'board:snapshot:request') {
          void sendBoard().catch((error) =>
            deps.logger.error({ err: error }, 'Local KDS socket snapshot failed')
          );
        }
        // 'auth' and anything else: ignored, the ticket already authenticated this socket.
      });

      const ping = setInterval(() => {
        // No pong (or any frame) since the last ping: the peer is gone. Without this a dead
        // screen kept its slot, and eight of them locked the device out with 4429.
        if (!alive) {
          socket.terminate();
          return;
        }
        alive = false;
        if (socket.readyState === socket.OPEN) socket.ping();
        // A lock that began while the socket was idle closes it too, not only the next change.
        void licenceAllows().catch(() => undefined);
      }, pingMs);
      if (typeof ping.unref === 'function') ping.unref();

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(ping);
        stopWatching?.();
        const left = (open.get(kds.deviceId) ?? 1) - 1;
        if (left <= 0) open.delete(kds.deviceId);
        else open.set(kds.deviceId, left);
      };
      socket.on('close', cleanup);
      socket.on('error', cleanup);
    }
  );
}
