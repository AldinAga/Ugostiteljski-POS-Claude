import type { FastifyInstance } from 'fastify';
import type { Logger } from '../../core/logger.js';
import type { LocalOrderService } from './local-order.service.js';

/**
 * Local-first order CREATE (Phase 2 offline-POS slice 1 of N; see
 * docs/superpowers/specs/2026-08-18-offline-order-creation.md). Only order creation goes
 * through the Gateway in this slice -- add-item / send-to-kitchen / payment stay cloud-direct
 * (see the design doc's "Deferred" section).
 *
 *   POST /orders            create an order locally (local_orders + outbox row, one tx)
 *   GET  /orders/:id/local  local order + sync status (debugging/POS-local use only --
 *                           NOT a substitute for cloud-api's authoritative GET /orders/:id)
 */
export function registerOrderRoutes(
  gateway: FastifyInstance,
  localOrderService: LocalOrderService,
  logger: Logger,
): void {
  gateway.post('/orders', async (request, reply) => {
    const body = request.body as {
      id?: string;
      tenantId?: string;
      locationId?: string;
      tableId?: string;
      areaId?: string;
      employeeId?: string;
      type?: string;
      guestCount?: number;
      currency?: string;
      note?: string;
      businessDate?: string;
    };

    if (!body?.tenantId || !body?.locationId) {
      return reply.status(400).send({ error: 'tenantId and locationId are required' });
    }

    try {
      const order = localOrderService.createOrder({
        id: body.id,
        tenantId: body.tenantId,
        locationId: body.locationId,
        tableId: body.tableId,
        areaId: body.areaId,
        employeeId: body.employeeId,
        type: body.type,
        guestCount: body.guestCount,
        currency: body.currency,
        note: body.note,
        businessDate: body.businessDate,
      });

      // Response shape mirrors cloud-api's OrderResponse (order.controller.ts) closely enough
      // for pos-web's cart store to consume it unchanged -- revision/status/items are
      // synthesized locally since no cloud order exists yet (it's created once this row's
      // outbox event syncs).
      return reply.status(201).send({
        id: order.id,
        revision: 1,
        status: 'open',
        currency: order.currency,
        totalMinor: 0,
        items: [],
        localSequence: order.local_sequence,
        synced: false,
      });
    } catch (error) {
      logger.error({ err: error }, 'Failed to create local order');
      return reply.status(500).send({ error: 'Failed to create order' });
    }
  });

  gateway.get('/orders/:id/local', async (request, reply) => {
    const { id } = request.params as { id: string };
    const order = localOrderService.getById(id);
    if (!order) {
      return reply.status(404).send({ error: 'Order not found' });
    }
    return reply.send({ order, synced: localOrderService.isSynced(id) });
  });
}
