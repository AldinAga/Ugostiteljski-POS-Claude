import type { FastifyInstance } from 'fastify';
import type { Logger } from '../../core/logger.js';
import type { LocalOrderRow, LocalOrderItemRow, LocalOrderService } from './local-order.service.js';

/**
 * Local-first order CREATE + add-item + send-to-kitchen (Phase 2 offline-POS slices 1-2; see
 * docs/superpowers/specs/2026-08-18-offline-order-creation.md). Payment / cash-shifts / catalog
 * cache stay cloud-direct (see the design doc's "Deferred" section).
 *
 *   POST /orders                          create an order locally (local_orders + outbox, one tx)
 *   POST /orders/:localOrderId/items      add an item locally (local_order_items + outbox, one tx)
 *   POST /orders/:localOrderId/send-to-kitchen  mark pending local items sent (+ outbox, one tx)
 *   GET  /orders/:id/local                 local order + sync status (debugging/POS-local use only --
 *                                          NOT a substitute for cloud-api's authoritative GET /orders/:id)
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

  gateway.post('/orders/:localOrderId/items', async (request, reply) => {
    const { localOrderId } = request.params as { localOrderId: string };
    const body = request.body as {
      id?: string;
      productId?: string;
      productName?: string;
      quantity?: number;
      unitPriceMinor?: number;
      kitchenStation?: string;
      employeeId?: string;
    };

    if (!body?.productName) {
      return reply.status(400).send({ error: 'productName is required' });
    }
    if (!Number.isInteger(body.quantity) || (body.quantity as number) <= 0) {
      return reply.status(400).send({ error: 'quantity must be a positive integer' });
    }
    if (!Number.isInteger(body.unitPriceMinor) || (body.unitPriceMinor as number) < 0) {
      return reply.status(400).send({ error: 'unitPriceMinor must be a non-negative integer' });
    }

    try {
      const result = localOrderService.addItem(localOrderId, {
        id: body.id,
        productId: body.productId,
        productName: body.productName,
        quantity: body.quantity as number,
        unitPriceMinor: body.unitPriceMinor as number,
        kitchenStation: body.kitchenStation,
        employeeId: body.employeeId,
      });

      if (!result) {
        return reply.status(404).send({ error: 'Order not found' });
      }

      return reply.status(201).send(toOrderResponse(localOrderService, result.order, result.items));
    } catch (error) {
      logger.error({ err: error }, 'Failed to add item to local order');
      return reply.status(500).send({ error: 'Failed to add item to order' });
    }
  });

  gateway.post('/orders/:localOrderId/send-to-kitchen', async (request, reply) => {
    const { localOrderId } = request.params as { localOrderId: string };
    const body = request.body as { employeeId?: string } | undefined;

    try {
      const result = localOrderService.sendToKitchen(localOrderId, { employeeId: body?.employeeId });

      if (!result) {
        return reply.status(404).send({ error: 'Order not found' });
      }

      return reply.send(toOrderResponse(localOrderService, result.order, result.items));
    } catch (error) {
      logger.error({ err: error }, 'Failed to send local order to kitchen');
      return reply.status(500).send({ error: 'Failed to send order to kitchen' });
    }
  });
}

/**
 * Shapes a local order + its local items into pos-web's OrderResponse contract (see
 * apps/pos-web/src/stores/cart.ts) so addProduct/sendToKitchen can consume Gateway responses
 * exactly like the create-order response. `revision` and `status` are synthesized locally
 * (same caveat as the create-order route's response — see the design doc §8, "Real order_number
 * surfaced back to the POS before sync"): there is no optimistic-lock revision counter for a
 * single local writer, so `revision` is simply derived from item count, and `status` flips to
 * 'sent' once any item has been sent to kitchen locally.
 */
function toOrderResponse(
  localOrderService: LocalOrderService,
  order: LocalOrderRow,
  items: LocalOrderItemRow[],
) {
  const anySent = items.some((item) => item.status === 'sent');
  const totalMinor = items.reduce((sum, item) => sum + item.line_total_minor, 0);

  return {
    id: order.id,
    revision: 1 + items.length,
    status: anySent ? 'sent' : 'open',
    currency: order.currency,
    totalMinor,
    items: items.map((item) => ({
      id: item.id,
      productId: item.product_id,
      productName: item.product_name,
      quantity: item.quantity,
      unitPriceMinor: item.unit_price_minor,
      lineTotalMinor: item.line_total_minor,
      status: item.status,
    })),
    localSequence: order.local_sequence,
    synced: localOrderService.isSynced(order.id),
  };
}
