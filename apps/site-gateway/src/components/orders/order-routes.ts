import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { Logger } from '../../core/logger.js';
import { resolveTenantScope } from '../../core/device-auth.js';
import type {
  LocalOrderRow,
  LocalOrderItemRow,
  LocalPaymentRow,
  LocalOrderService,
  LocalItemModifier,
} from './local-order.service.js';

/**
 * Local-first order CREATE + add-item + send-to-kitchen + payment capture (Phase 2 offline-POS
 * slices 1-3; see docs/superpowers/specs/2026-08-18-offline-order-creation.md). Cash-shifts /
 * catalog cache stay cloud-direct (see the design doc's "Deferred" section). Payment capture is
 * CASH ONLY offline -- card/terminal payments genuinely require a live connection and are
 * rejected here with 400 rather than pretending to work.
 *
 *   POST /orders                          create an order locally (local_orders + outbox, one tx)
 *   POST /orders/:localOrderId/items      add an item locally (local_order_items + outbox, one tx)
 *   POST /orders/:localOrderId/send-to-kitchen  mark pending local items sent (+ outbox, one tx)
 *   POST /orders/:localOrderId/payments   record a cash payment locally (local_payments + outbox, one tx)
 *   GET  /orders/:id/local                 local order + sync status (debugging/POS-local use only --
 *                                          NOT a substitute for cloud-api's authoritative GET /orders/:id)
 *
 * TENANCY: `tenantId` comes from the authenticated device (core/device-auth.ts) and NOTHING
 * else. It used to be read straight out of the request body with a truthiness check, so an
 * unauthenticated caller on the LAN chose which tenant's books an order and a cash payment
 * landed in. A body `tenantId` that disagrees with the device is now a 403, not a hint.
 */
export function registerOrderRoutes(
  gateway: FastifyInstance,
  localOrderService: LocalOrderService,
  logger: Logger
): void {
  gateway.post(
    '/orders',
    {
      schema: {
        body: Type.Object(
          {
            id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            // Accepted only so a disagreement can be REJECTED (403) rather than silently
            // ignored -- the value written is always the authenticated device's tenant.
            tenantId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            locationId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            tableId: Type.Optional(Type.String({ maxLength: 64 })),
            areaId: Type.Optional(Type.String({ maxLength: 64 })),
            employeeId: Type.Optional(Type.String({ maxLength: 64 })),
            type: Type.Optional(Type.String({ maxLength: 32 })),
            guestCount: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
            currency: Type.Optional(Type.String({ minLength: 3, maxLength: 3 })),
            note: Type.Optional(Type.String({ maxLength: 1000 })),
            businessDate: Type.Optional(Type.String({ maxLength: 10 })),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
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

      const scope = resolveTenantScope(request, reply, body);
      if (!scope) return reply;
      if (!scope.locationId) {
        return reply.status(400).send({ error: 'locationId is required' });
      }

      try {
        const order = localOrderService.createOrder({
          id: body.id,
          tenantId: scope.tenantId,
          locationId: scope.locationId,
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
    }
  );

  // Tenant-scoped: this used to return ANY order by id, so a caller who could guess/observe a
  // UUID read another business's order contents. A cross-tenant id now 404s (not 403) so the
  // route is not an existence oracle either.
  gateway.get(
    '/orders/:id/local',
    {
      schema: {
        params: Type.Object(
          { id: Type.String({ minLength: 1, maxLength: 64 }) },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const order = localOrderService.getById(id, { tenantId: request.tenantId });
      if (!order) {
        return reply.status(404).send({ error: 'Order not found' });
      }
      return reply.send({ order, synced: localOrderService.isSynced(id) });
    }
  );

  gateway.post(
    '/orders/:localOrderId/items',
    {
      schema: {
        params: Type.Object(
          { localOrderId: Type.String({ minLength: 1, maxLength: 64 }) },
          { additionalProperties: false }
        ),
        body: Type.Object(
          {
            id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            productId: Type.Optional(Type.String({ maxLength: 64 })),
            productName: Type.String({ minLength: 1, maxLength: 200 }),
            quantity: Type.Integer({ minimum: 1, maximum: 10000 }),
            unitPriceMinor: Type.Integer({ minimum: 0 }),
            kitchenStation: Type.Optional(Type.String({ maxLength: 64 })),
            employeeId: Type.Optional(Type.String({ maxLength: 64 })),
            modifiers: Type.Optional(
              Type.Array(
                Type.Object(
                  {
                    modifierId: Type.String({ minLength: 1, maxLength: 64 }),
                    name: Type.String({ minLength: 1, maxLength: 150 }),
                    // Negative deltas are legal (e.g. "Bez sira" discounts); the catalog DTO
                    // allows any integer here. The combined line total is still guarded against
                    // going negative below.
                    priceDeltaMinor: Type.Integer(),
                    quantity: Type.Integer({ minimum: 1, maximum: 10 }),
                  },
                  { additionalProperties: false }
                ),
                { maxItems: 20 }
              )
            ),
            note: Type.Optional(Type.String({ maxLength: 200 })),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const { localOrderId } = request.params as { localOrderId: string };
      const body = request.body as {
        id?: string;
        productId?: string;
        productName: string;
        quantity: number;
        unitPriceMinor: number;
        kitchenStation?: string;
        employeeId?: string;
        modifiers?: LocalItemModifier[];
        note?: string;
      };

      // Ownership is checked before the write: an order belonging to another tenant is
      // indistinguishable from one that does not exist.
      if (!localOrderService.getById(localOrderId, { tenantId: request.tenantId })) {
        return reply.status(404).send({ error: 'Order not found' });
      }

      // Modifier deltas may be negative (e.g. "Bez sira -5000"), but the resulting unit price
      // must not go negative -- mirrors cloud-api's OrderService.priceFromCatalog guard so an
      // offline-priced item and its cloud re-price never disagree on whether it was rejected.
      const modifierDeltaMinor = (body.modifiers ?? []).reduce(
        (sum, m) => sum + m.priceDeltaMinor * m.quantity,
        0
      );
      if (body.unitPriceMinor + modifierDeltaMinor < 0) {
        return reply.status(400).send({ error: 'Cena stavke ne može biti negativna' });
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
          modifiers: body.modifiers,
          note: body.note,
        });

        if (!result) {
          return reply.status(404).send({ error: 'Order not found' });
        }

        return reply
          .status(201)
          .send(toOrderResponse(localOrderService, result.order, result.items, logger));
      } catch (error) {
        logger.error({ err: error }, 'Failed to add item to local order');
        return reply.status(500).send({ error: 'Failed to add item to order' });
      }
    }
  );

  gateway.post(
    '/orders/:localOrderId/send-to-kitchen',
    {
      schema: {
        params: Type.Object(
          { localOrderId: Type.String({ minLength: 1, maxLength: 64 }) },
          { additionalProperties: false }
        ),
        body: Type.Optional(
          Type.Object(
            { employeeId: Type.Optional(Type.String({ maxLength: 64 })) },
            { additionalProperties: false }
          )
        ),
      },
    },
    async (request, reply) => {
      const { localOrderId } = request.params as { localOrderId: string };
      const body = request.body as { employeeId?: string } | undefined;

      if (!localOrderService.getById(localOrderId, { tenantId: request.tenantId })) {
        return reply.status(404).send({ error: 'Order not found' });
      }

      try {
        const result = localOrderService.sendToKitchen(localOrderId, {
          employeeId: body?.employeeId,
        });

        if (!result) {
          return reply.status(404).send({ error: 'Order not found' });
        }

        return reply.send(toOrderResponse(localOrderService, result.order, result.items, logger));
      } catch (error) {
        logger.error({ err: error }, 'Failed to send local order to kitchen');
        return reply.status(500).send({ error: 'Failed to send order to kitchen' });
      }
    }
  );

  gateway.post(
    '/orders/:localOrderId/payments',
    {
      schema: {
        params: Type.Object(
          { localOrderId: Type.String({ minLength: 1, maxLength: 64 }) },
          { additionalProperties: false }
        ),
        body: Type.Object(
          {
            id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            methodType: Type.Optional(Type.String({ maxLength: 32 })),
            amountMinor: Type.Integer({ minimum: 1 }),
            tipMinor: Type.Optional(Type.Integer({ minimum: 0 })),
            currency: Type.Optional(Type.String({ minLength: 3, maxLength: 3 })),
            reference: Type.Optional(Type.String({ maxLength: 200 })),
            employeeId: Type.Optional(Type.String({ maxLength: 64 })),
            cashSessionId: Type.Optional(Type.String({ maxLength: 64 })),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const { localOrderId } = request.params as { localOrderId: string };
      const body = request.body as {
        id?: string;
        methodType?: string;
        amountMinor?: number;
        tipMinor?: number;
        currency?: string;
        reference?: string;
        employeeId?: string;
        cashSessionId?: string;
      };

      // Offline recording is CASH ONLY -- card/terminal payments genuinely require a live
      // connection to a card terminal / payment gateway, which the whole point of this route is
      // to work without. Reject rather than silently accepting and pretending it captured a card
      // payment (see schema.sql's comment on local_payments and the design doc's scope note).
      const methodType = body.methodType ?? 'cash';
      if (methodType !== 'cash') {
        return reply
          .status(400)
          .send({ error: `Offline payment recording only supports 'cash' (got '${methodType}')` });
      }

      if (!localOrderService.getById(localOrderId, { tenantId: request.tenantId })) {
        return reply.status(404).send({ error: 'Order not found' });
      }

      try {
        const result = localOrderService.recordPayment(localOrderId, {
          id: body.id,
          methodType,
          amountMinor: body.amountMinor as number,
          tipMinor: body.tipMinor,
          currency: body.currency,
          reference: body.reference,
          employeeId: body.employeeId,
          cashSessionId: body.cashSessionId,
        });

        if (!result) {
          return reply.status(404).send({ error: 'Order not found' });
        }

        return reply
          .status(201)
          .send(toPaymentResponse(localOrderService, result.order, result.payment));
      } catch (error) {
        logger.error({ err: error }, 'Failed to record local payment');
        return reply.status(500).send({ error: 'Failed to record payment' });
      }
    }
  );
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
  logger?: Logger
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
      modifiers: parseModifiersJson(item.modifiers_json, item.id, logger),
      note: item.note,
    })),
    localSequence: order.local_sequence,
    synced: localOrderService.isSynced(order.id),
  };
}

/**
 * Safe-parses a stored item's `modifiers_json` column. A corrupt row (bad JSON, or JSON that
 * is not an array -- neither should happen through the normal addItem path, but this column is
 * read back on every GET/POST response, including after an offline sync event may have written
 * it some other way) used to 500 the whole order response via an uncaught JSON.parse throw.
 * Falls back to `[]` and logs a warning instead, so one bad item can't take the order down.
 */
function parseModifiersJson(raw: string | null | undefined, itemId: string, logger?: Logger) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      logger?.warn({ itemId, modifiersJson: raw }, 'modifiers_json is not an array; using []');
      return [];
    }
    return parsed;
  } catch (error) {
    logger?.warn(
      { itemId, err: error, modifiersJson: raw },
      'Failed to parse modifiers_json; using []'
    );
    return [];
  }
}

/**
 * Shapes a local order + a just-recorded local payment into a cloud-api Payment-like response
 * shape (see apps/cloud-api/src/modules/payments/payment.service.ts's `findPayment`) closely
 * enough for pos-web's PaymentPage to consume unchanged. `status` is always `'captured'` --
 * offline recording only ever writes a completed cash payment, never a pending/failed one (see
 * schema.sql's comment on local_payments for why card is out of scope entirely rather than
 * modeled as a "pending" state here). `synced` mirrors the order-response contract's own field:
 * false until this payment's `order.payment_recorded.offline` outbox event has been delivered
 * to cloud-api.
 */
function toPaymentResponse(
  localOrderService: LocalOrderService,
  order: LocalOrderRow,
  payment: LocalPaymentRow
) {
  return {
    id: payment.id,
    orderId: order.id,
    methodType: payment.method_type,
    status: 'captured',
    amountMinor: payment.amount_minor,
    tipMinor: payment.tip_minor,
    currency: payment.currency,
    reference: payment.reference,
    employeeId: payment.employee_id,
    cashSessionId: payment.cash_session_id,
    createdAt: payment.created_at,
    synced: localOrderService.isSynced(order.id),
  };
}
