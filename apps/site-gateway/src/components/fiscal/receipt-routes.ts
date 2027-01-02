import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { resolveTenantScope } from '../../core/device-auth.js';
import {
  requireEmployeePermission,
  type EmployeeAssertionVerifier,
} from '../../core/employee-assertion.js';
import type { LocalOrderService } from '../orders/local-order.service.js';
import { ReceiptModeError, type ReceiptModeService } from './receipt-mode.service.js';

/**
 * The receipt choice (fiscal or non-fiscal) and the training mode behind it.
 *
 *   GET  /fiscal/receipt-mode    { trainingMode, trainingSuspended, trainingAvailable, complianceMode, canChooseNonFiscal }
 *                                read by the till when it opens a payment; if the read fails the till
 *                                offers the fiscal receipt only
 *   PUT  /fiscal/training-mode   owner only (fiscal.training.manage); 409 TRAINING_CLOSED once a real
 *                                fiscal receipt was issued here; every switch is recorded
 *   POST /fiscal/proforma        a bill preview, "NIJE FISKALNI RAČUN": no payment, no close, no PFR
 *
 * The closing choice itself rides on POST /orders/:id/payments (receiptKind), see order-routes.ts.
 */
export function registerReceiptRoutes(
  gateway: FastifyInstance,
  receiptMode: ReceiptModeService,
  localOrders: LocalOrderService,
  employeeAuth: EmployeeAssertionVerifier
): void {
  gateway.get('/fiscal/receipt-mode', async (request, reply) => {
    const scope = resolveTenantScope(request, reply, {});
    if (!scope) return reply;
    return reply.send(receiptMode.status(scope));
  });

  gateway.put(
    '/fiscal/training-mode',
    {
      schema: {
        body: Type.Object({ enabled: Type.Boolean() }, { additionalProperties: false }),
      },
    },
    async (request, reply) => {
      const scope = resolveTenantScope(request, reply, {});
      if (!scope) return reply;
      // The device only proves which till is calling; switching the test mode is the owner's.
      const owner = requireEmployeePermission(
        request,
        reply,
        employeeAuth,
        'fiscal.training.manage'
      );
      if (!owner) return reply;

      const { enabled } = request.body as { enabled: boolean };
      try {
        const status = receiptMode.setTraining(scope, enabled, {
          employeeId: owner.employeeId,
          deviceId: request.device?.id ?? null,
        });
        return reply.send(status);
      } catch (error) {
        if (error instanceof ReceiptModeError) {
          return reply.status(409).send({ error: error.message, code: error.code });
        }
        throw error;
      }
    }
  );

  gateway.post(
    '/fiscal/proforma',
    {
      schema: {
        body: Type.Object(
          { orderId: Type.String({ minLength: 1, maxLength: 64 }) },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const scope = resolveTenantScope(request, reply, {});
      if (!scope) return reply;
      const { orderId } = request.body as { orderId: string };

      const order = localOrders.getById(orderId, { tenantId: scope.tenantId });
      if (!order || order.location_id !== scope.locationId) {
        return reply
          .status(404)
          .send({ error: 'Porudžbina nije pronađena', code: 'ORDER_NOT_FOUND' });
      }
      // One read of the money: total, paid and remaining come from the same summary, so a payment
      // landing between two calls cannot make the printed remainder wrong.
      const summary = localOrders.getPaymentSummary(orderId)!;
      if (summary.closed) {
        return reply.status(409).send({ error: 'Račun je već plaćen', code: 'ORDER_CLOSED' });
      }

      receiptMode.recordProforma(
        scope,
        orderId,
        { deviceId: request.device?.id ?? null },
        summary.totalMinor,
        summary.paidMinor
      );
      return reply.send({
        receiptKind: 'proforma',
        title: 'NIJE FISKALNI RAČUN',
        currency: order.currency,
        totalMinor: summary.totalMinor,
        paidMinor: summary.paidMinor,
        remainingMinor: summary.remainingMinor,
        closed: false,
        items: localOrders
          .getItems(orderId)
          .filter((i) => i.status !== 'voided')
          .map((i) => ({
            name: i.product_name,
            quantity: i.quantity,
            unitPriceMinor: i.unit_price_minor,
            lineTotalMinor: i.line_total_minor,
          })),
        issuedAt: new Date().toISOString(),
      });
    }
  );
}
