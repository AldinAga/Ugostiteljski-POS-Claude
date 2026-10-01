import type { FastifyInstance, FastifyReply } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { Logger } from '../../core/logger.js';
import { resolveTenantScope } from '../../core/device-auth.js';
import { AdoptConflictError, PaymentGuardError } from './local-order.service.js';
import type {
  AdoptCloudOrderInput,
  LocalOrderRow,
  LocalOrderItemRow,
  LocalPaymentRow,
  LocalPaymentSummary,
  LocalOrderService,
  LocalItemModifier,
} from './local-order.service.js';

/**
 * Local-first order CREATE + add-item + send-to-kitchen + payment capture (Phase 2 offline-POS
 * slices 1-3; see docs/superpowers/specs/2026-08-18-offline-order-creation.md). Cash-shifts /
 * catalog cache stay cloud-direct (see the design doc's "Deferred" section). Payment capture
 * accepts cash and card (card split-bill spec §3.3): the card terminal authorises with its own
 * acquirer independently of this WAN link, so the gateway records the confirmed outcome. Other
 * tenders (voucher, ...) are still 400.
 *
 *   GET  /orders/:localOrderId/payments   totals + captured payments (split-bill remainder)
 *   POST /orders/:localOrderId/payments/:paymentId/void   void a payment before the order closes
 *
 *   POST /orders                          create an order locally (local_orders + outbox, one tx)
 *   POST /orders/:localOrderId/items      add an item locally (local_order_items + outbox, one tx)
 *   POST /orders/:localOrderId/items/:itemId/void  remove an item from an open bill (+ outbox, one tx)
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

  // The table's open bill on THIS gateway, so the till can reopen an occupied table with the WAN
  // down (the bill lives here). `{ order: null }` -- not a 404 -- when there is none: "no local
  // bill" is an answer the till acts on (it then asks the cloud), not an error.
  gateway.get(
    '/orders/open',
    {
      schema: {
        querystring: Type.Object(
          { tableId: Type.String({ minLength: 1, maxLength: 64 }) },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const { tableId } = request.query as { tableId: string };
      const scope = resolveTenantScope(request, reply);
      if (!scope) return reply;
      const found = localOrderService.findOpenOrderForTable(tableId, {
        tenantId: scope.tenantId,
        locationId: scope.locationId || undefined,
      });
      return reply.send({
        order: found ? toOrderResponse(localOrderService, found.order, found.items, logger) : null,
      });
    }
  );

  // Adopt a bill that exists only in the cloud (a QR guest order) so the till can add, send,
  // void and pay it through this gateway like any other bill. The till sends the order as it
  // read it from cloud-api (it holds the user session the gateway does not have); nothing is
  // re-emitted to the cloud for what it already has -- see LocalOrderService.adoptCloudOrder.
  gateway.post(
    '/orders/:localOrderId/adopt',
    {
      schema: {
        params: Type.Object(
          { localOrderId: Type.String({ minLength: 1, maxLength: 64 }) },
          { additionalProperties: false }
        ),
        body: Type.Object(
          {
            tableId: Type.Optional(Type.String({ maxLength: 64 })),
            areaId: Type.Optional(Type.String({ maxLength: 64 })),
            currency: Type.String({ minLength: 3, maxLength: 3 }),
            businessDate: Type.Optional(Type.String({ maxLength: 10 })),
            payments: Type.Array(
              Type.Object(
                {
                  id: Type.String({ minLength: 1, maxLength: 64 }),
                  methodType: Type.String({ minLength: 1, maxLength: 32 }),
                  amountMinor: Type.Integer({ minimum: 1 }),
                  tipMinor: Type.Optional(Type.Integer({ minimum: 0 })),
                  reference: Type.Optional(
                    Type.Union([Type.String({ maxLength: 150 }), Type.Null()])
                  ),
                },
                { additionalProperties: false }
              ),
              { maxItems: 50 }
            ),
            items: Type.Array(
              Type.Object(
                {
                  id: Type.String({ minLength: 1, maxLength: 64 }),
                  productId: Type.Optional(
                    Type.Union([Type.String({ maxLength: 64 }), Type.Null()])
                  ),
                  productName: Type.String({ minLength: 1, maxLength: 200 }),
                  quantity: Type.Integer({ minimum: 1, maximum: 10000 }),
                  unitPriceMinor: Type.Integer(),
                  lineTotalMinor: Type.Integer({ minimum: 0 }),
                  status: Type.String({ minLength: 1, maxLength: 32 }),
                  modifiers: Type.Optional(
                    Type.Array(
                      Type.Object({
                        modifierId: Type.Optional(
                          Type.Union([Type.String({ maxLength: 64 }), Type.Null()])
                        ),
                        name: Type.String({ minLength: 1, maxLength: 150 }),
                        priceDeltaMinor: Type.Integer(),
                        quantity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
                      }),
                      { maxItems: 20 }
                    )
                  ),
                  note: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
                },
                { additionalProperties: true }
              ),
              { maxItems: 500 }
            ),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const { localOrderId } = request.params as { localOrderId: string };
      const body = request.body as Omit<AdoptCloudOrderInput, 'id' | 'tenantId' | 'locationId'>;
      const scope = resolveTenantScope(request, reply);
      if (!scope) return reply;
      if (!scope.locationId) {
        return reply.status(400).send({ error: 'locationId is required' });
      }

      try {
        const result = localOrderService.adoptCloudOrder({
          ...body,
          items: body.items.map((item) => ({
            ...item,
            modifiers: item.modifiers?.map((m) => ({
              ...m,
              modifierId: m.modifierId ?? undefined,
            })),
          })),
          id: localOrderId,
          tenantId: scope.tenantId,
          locationId: scope.locationId,
        });
        // Another tenant's order id is indistinguishable from one that does not exist.
        if (!result) return reply.status(404).send({ error: 'Porudžbina nije pronađena' });
        return reply
          .status(result.created ? 201 : 200)
          .send(toOrderResponse(localOrderService, result.order, result.items, logger));
      } catch (error) {
        if (error instanceof AdoptConflictError) {
          return reply.status(409).send({ error: error.message, code: 'ADOPT_CONFLICT' });
        }
        logger.error({ err: error }, 'Failed to adopt cloud order');
        return reply.status(500).send({ error: 'Failed to adopt order' });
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
        return reply.status(404).send({ error: 'Porudžbina nije pronađena' });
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
          return reply.status(404).send({ error: 'Porudžbina nije pronađena' });
        }

        return reply
          .status(201)
          .send(toOrderResponse(localOrderService, result.order, result.items, logger));
      } catch (error) {
        if (error instanceof PaymentGuardError) return sendGuardError(reply, error);
        logger.error({ err: error }, 'Failed to add item to local order');
        return reply.status(500).send({ error: 'Failed to add item to order' });
      }
    }
  );

  // Removing an item from an open bill (final review C1). It used to be voided on cloud-api
  // only, which left it in this gateway's total -- the one payments and the fiscal receipt use.
  gateway.post(
    '/orders/:localOrderId/items/:itemId/void',
    {
      schema: {
        params: Type.Object(
          {
            localOrderId: Type.String({ minLength: 1, maxLength: 64 }),
            itemId: Type.String({ minLength: 1, maxLength: 64 }),
          },
          { additionalProperties: false }
        ),
        body: Type.Optional(
          Type.Object(
            {
              employeeId: Type.Optional(Type.String({ maxLength: 64 })),
              reason: Type.Optional(Type.String({ maxLength: 200 })),
            },
            { additionalProperties: false }
          )
        ),
      },
    },
    async (request, reply) => {
      const { localOrderId, itemId } = request.params as { localOrderId: string; itemId: string };
      const body = request.body as { employeeId?: string; reason?: string } | undefined;

      // Ownership before the write: another tenant's order is indistinguishable from none.
      if (!localOrderService.getById(localOrderId, { tenantId: request.tenantId })) {
        return reply.status(404).send({ error: 'Porudžbina nije pronađena' });
      }

      try {
        const result = localOrderService.voidItem(localOrderId, itemId, {
          employeeId: body?.employeeId,
          reason: body?.reason,
        });
        if (!result) {
          return reply.status(404).send({ error: 'Porudžbina nije pronađena' });
        }
        return reply.send(toOrderResponse(localOrderService, result.order, result.items, logger));
      } catch (error) {
        if (error instanceof PaymentGuardError) return sendGuardError(reply, error);
        logger.error({ err: error }, 'Failed to void local order item');
        return reply.status(500).send({ error: 'Failed to void item' });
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
            methodType: Type.Optional(Type.Union([Type.Literal('cash'), Type.Literal('card')])),
            amountMinor: Type.Integer({ minimum: 1 }),
            tipMinor: Type.Optional(Type.Integer({ minimum: 0 })),
            currency: Type.Optional(Type.String({ minLength: 3, maxLength: 3 })),
            reference: Type.Optional(Type.String({ maxLength: 150 })),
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

      // Spec §3.3: card is recorded offline because the standalone terminal authorises with its
      // own acquirer regardless of this gateway's WAN; the schema's literal union keeps every
      // other tender a 400.
      const methodType = body.methodType ?? 'cash';

      if (!localOrderService.getById(localOrderId, { tenantId: request.tenantId })) {
        return reply.status(404).send({ error: 'Porudžbina nije pronađena' });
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
          return reply.status(404).send({ error: 'Porudžbina nije pronađena' });
        }

        return reply.status(201).send({
          ...toPaymentResponse(localOrderService, result.order, result.payment),
          summary: toSummaryResponse(localOrderService, result.order, result.summary),
        });
      } catch (error) {
        if (error instanceof PaymentGuardError) return sendGuardError(reply, error);
        logger.error({ err: error }, 'Failed to record local payment');
        return reply.status(500).send({ error: 'Failed to record payment' });
      }
    }
  );

  gateway.get(
    '/orders/:localOrderId/payments',
    {
      schema: {
        params: Type.Object(
          { localOrderId: Type.String({ minLength: 1, maxLength: 64 }) },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const { localOrderId } = request.params as { localOrderId: string };
      const order = localOrderService.getById(localOrderId, { tenantId: request.tenantId });
      if (!order) {
        return reply.status(404).send({ error: 'Porudžbina nije pronađena' });
      }
      const summary = localOrderService.getPaymentSummary(localOrderId)!;
      return reply.send(toSummaryResponse(localOrderService, order, summary));
    }
  );

  gateway.post(
    '/orders/:localOrderId/payments/:paymentId/void',
    {
      schema: {
        params: Type.Object(
          {
            localOrderId: Type.String({ minLength: 1, maxLength: 64 }),
            paymentId: Type.String({ minLength: 1, maxLength: 64 }),
          },
          { additionalProperties: false }
        ),
        body: Type.Optional(
          Type.Object(
            {
              employeeId: Type.Optional(Type.String({ maxLength: 64 })),
              reason: Type.Optional(Type.String({ maxLength: 200 })),
            },
            { additionalProperties: false }
          )
        ),
      },
    },
    async (request, reply) => {
      const { localOrderId, paymentId } = request.params as {
        localOrderId: string;
        paymentId: string;
      };
      const body = request.body as { employeeId?: string; reason?: string } | undefined;

      const order = localOrderService.getById(localOrderId, { tenantId: request.tenantId });
      if (!order) {
        return reply.status(404).send({ error: 'Porudžbina nije pronađena' });
      }

      try {
        const result = localOrderService.voidPayment(localOrderId, paymentId, {
          employeeId: body?.employeeId,
          reason: body?.reason,
        });
        if (!result) {
          return reply.status(404).send({ error: 'Porudžbina nije pronađena' });
        }
        return reply.send({
          payment: toPaymentResponse(localOrderService, order, result.payment),
          summary: toSummaryResponse(localOrderService, order, result.summary),
        });
      } catch (error) {
        if (error instanceof PaymentGuardError) return sendGuardError(reply, error);
        logger.error({ err: error }, 'Failed to void local payment');
        return reply.status(500).send({ error: 'Failed to void payment' });
      }
    }
  );
}

/** Business-rule refusals are state conflicts (409); a payment/item not on this order is a 404. */
function sendGuardError(reply: FastifyReply, err: PaymentGuardError) {
  const status = err.code === 'PAYMENT_NOT_FOUND' || err.code === 'ITEM_NOT_FOUND' ? 404 : 409;
  return reply.status(status).send({
    error: err.message,
    code: err.code,
    ...(err.remainingMinor !== undefined ? { remainingMinor: err.remainingMinor } : {}),
  });
}

function toSummaryResponse(
  localOrderService: LocalOrderService,
  order: LocalOrderRow,
  summary: LocalPaymentSummary
) {
  return {
    totalMinor: summary.totalMinor,
    paidMinor: summary.paidMinor,
    remainingMinor: summary.remainingMinor,
    closed: summary.closed,
    payments: summary.payments.map((p) => toPaymentResponse(localOrderService, order, p)),
  };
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
  // Voided lines stay in `items` (pos-web drops them by status) but never in the total -- the
  // same figure LocalOrderService.getPaymentSummary guards payments against.
  const liveItems = items.filter((item) => item.status !== 'voided');
  const anySent = liveItems.some((item) => item.status === 'sent');
  const totalMinor = liveItems.reduce((sum, item) => sum + item.line_total_minor, 0);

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
 * enough for pos-web's PaymentPage to consume unchanged. `status` is the stored 'captured' |
 * 'voided' (v13) -- never pending/failed, the gateway records only outcomes the cashier
 * confirmed. `synced` mirrors the order-response contract's own field:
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
    status: payment.status,
    amountMinor: payment.amount_minor,
    tipMinor: payment.tip_minor,
    currency: payment.currency,
    reference: payment.reference,
    employeeId: payment.employee_id,
    cashSessionId: payment.cash_session_id,
    createdAt: payment.created_at,
    // v15: taken in the cloud before the till adopted the bill; voidable only there.
    adopted: payment.adopted === 1,
    synced: localOrderService.isSynced(order.id),
  };
}
