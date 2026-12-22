/**
 * The gateway's own kitchen routes (Phase 1 of docs/superpowers/specs/2026-12-22-gateway-local-kds-plan.md):
 *
 *   GET   /api/backend/kds/board                  the kitchen board, from the cloud or from here
 *   PATCH /api/backend/kds/items/:itemId/bump     move an item forward, ALWAYS through the local queue
 *
 * They are registered by cloud-proxy.ts inside its own scope, after the onRequest hook (so the
 * terminal is authenticated and the Origin is checked) and next to the http-proxy wildcard, which
 * a static route beats. Every other `/api/backend/*` call still goes to the cloud untouched.
 *
 * Every route checks the licence FIRST, GET included (components/kds/kds-licence-gate.ts): the hard
 * lock lets every GET through, so it cannot be relied on for reading.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { HardLockState } from '../components/hard-lock.js';
import { judgeKdsLicence } from '../components/kds/kds-licence-gate.js';
import { KdsSourceSelector } from '../components/kds/kds-source-selector.js';
import type { KdsScope, LocalKdsService } from '../components/kds/local-kds.service.js';

/** What the cloud answered to a board request. A request that got no answer throws instead. */
export interface CloudBoardAnswer {
  status: number;
  contentType: string | null;
  body: string;
}

export interface LocalKdsRouteDeps {
  service: LocalKdsService;
  /** The licence state, as the hard lock computes it (offline, from the signed licence). */
  getLicenceState: () => Promise<Pick<HardLockState, 'isLocked' | 'reasonCode'>>;
  fetchCloudBoard: (request: FastifyRequest) => Promise<CloudBoardAnswer>;
  selector?: KdsSourceSelector;
  /**
   * Serve the gateway's own board while it holds changes the cloud has not acknowledged, even
   * when the cloud answers. Off by default: the local board only knows orders sent from this
   * gateway, so with it on a cloud-origin ticket (QR, another site device) is missing until the
   * queue has drained. Default is "serve local only when the cloud is known unreachable".
   */
  serveLocalWhilePending?: boolean;
}

const BUMP_TARGETS = new Set(['preparing', 'ready']);

function localScope(request: FastifyRequest): KdsScope | null {
  const device = request.device;
  if (!device || !device.locationId) return null;
  return { tenantId: device.tenantId, locationId: device.locationId, deviceId: device.id };
}

function refuse(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.status(status).send({ statusCode: status, code, message });
}

export function registerLocalKdsRoutes(scope: FastifyInstance, deps: LocalKdsRouteDeps): void {
  const selector = deps.selector ?? new KdsSourceSelector();

  const serveLocal = (
    reply: FastifyReply,
    kds: KdsScope,
    stationId: string | undefined,
    licenceLock: 'expired' | null
  ) => {
    const board = deps.service.board(kds, { stationId });
    return reply.header('x-kds-source', 'local').send({
      station: { id: stationId ?? 'local', code: 'LOCAL', name: 'Lokalna tabla' },
      orders: board.orders,
      source: 'local',
      lastSyncedAt: null,
      pendingSyncCount: board.pendingSyncCount,
      unroutedCount: board.unroutedCount,
      licenceLock,
    });
  };

  scope.get('/api/backend/kds/board', async (request, reply) => {
    const kds = localScope(request);
    if (!kds) return refuse(reply, 400, 'KDS_LOCATION_REQUIRED', 'Uređaj nema lokaciju.');
    const stationId = (request.query as { stationId?: unknown } | undefined)?.stationId;
    const station = typeof stationId === 'string' && stationId ? stationId : undefined;

    const verdict = judgeKdsLicence(await deps.getLicenceState(), { kind: 'read' });
    if (!verdict.allow) return reply.status(verdict.status).send(verdict.body);
    // A real expiry: the cloud would answer 402, the kitchen keeps its board.
    if (verdict.licenceLock === 'expired') return serveLocal(reply, kds, station, 'expired');

    if (selector.source() === 'local') {
      // Never wait for a dead cloud on a polling screen; look again at most every interval.
      if (selector.shouldProbe()) {
        void deps.fetchCloudBoard(request).then(
          (answer) => selector.report(answer.status < 500),
          () => selector.report(false)
        );
      }
      return serveLocal(reply, kds, station, null);
    }
    if (deps.serveLocalWhilePending && deps.service.pendingSyncCount(kds) > 0) {
      return serveLocal(reply, kds, station, null);
    }

    let answer: CloudBoardAnswer;
    try {
      answer = await deps.fetchCloudBoard(request);
    } catch {
      selector.report(false);
      return serveLocal(reply, kds, station, null);
    }
    if (answer.status >= 500) {
      selector.report(false);
      return serveLocal(reply, kds, station, null);
    }
    selector.report(true);
    if (answer.status === 402 && /"code"\s*:\s*"subscription_expired"/.test(answer.body)) {
      return serveLocal(reply, kds, station, 'expired');
    }
    if (answer.contentType) reply.header('content-type', answer.contentType);
    return reply.header('x-kds-source', 'cloud').status(answer.status).send(answer.body);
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
    const verdict = judgeKdsLicence(await deps.getLicenceState(), {
      kind: 'bump',
      itemExists: deps.service.itemExists(kds, itemId),
    });
    if (!verdict.allow) return reply.status(verdict.status).send(verdict.body);

    let result;
    try {
      result = deps.service.bump(kds, itemId, {
        orderId: body.orderId,
        toStatus: body.toStatus as 'preparing' | 'ready',
        employeeId: typeof body.employeeId === 'string' ? body.employeeId : null,
      });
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
      case 'not_found':
        return refuse(reply, 404, 'KDS_ITEM_NOT_FOUND', 'Stavka nije pronađena.');
    }
  });
}
