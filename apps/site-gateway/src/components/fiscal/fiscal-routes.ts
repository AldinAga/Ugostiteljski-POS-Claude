import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { Logger } from '../../core/logger.js';
import { resolveTenantScope } from '../../core/device-auth.js';
import type { FiscalizationService } from './fiscalization.service.js';
import type { InvoiceType, TransactionType, PaymentType, FiscalComplianceMode } from './types.js';

/**
 * Fiscalization HTTP surface (Phase 5).
 *
 *   POST /fiscal/invoices          issue (or return existing) fiscal document for an order;
 *                                  400 PAYMENTS_TOTAL_MISMATCH when the tenders do not sum to the total
 *                                  400 ITEMS_TOTAL_MISMATCH when the item lines do not sum to it
 *   GET  /fiscal/invoices/:id      document status
 *   GET  /fiscal/profiles          list configured fiscal profiles (includes fiscal_compliance_mode)
 *   POST /fiscal/profiles          register/update a fiscal profile (accepts apiKeyRef, never a raw key)
 *
 * SECURITY: every route here is behind the device-auth hook (core/device-auth.ts) and tenant-
 * scoped to the authenticated device. `POST /fiscal/profiles` was previously reachable by
 * anyone on the LAN, who could therefore point a location's `provider` at 'mock' and have the
 * gateway hand out fake MOCK- invoice numbers for real sales, or set
 * `fiscalComplianceMode: 'disabled'` to stop fiscalizing entirely.
 */

const PAYMENT_TYPES = ['Cash', 'Card', 'WireTransfer', 'Check', 'Voucher', 'Other'] as const;

const FISCAL_COMPLIANCE_MODES = ['required', 'optional', 'disabled'] as const;

/**
 * FAIL-CLOSED DEFAULT. A location that never registered a profile, or registered one without
 * naming a mode, is treated as `required` -- fiscalization is a legal obligation and "we never
 * configured it" must block a terminal fiscal failure, not wave the sale through. The previous
 * `?? 'optional'` here (and the matching column default) meant the unconfigured state was the
 * permissive one.
 */
const DEFAULT_COMPLIANCE_MODE: FiscalComplianceMode = 'required';

export function registerFiscalRoutes(
  gateway: FastifyInstance,
  fiscalService: FiscalizationService,
  logger: Logger
): void {
  gateway.post(
    '/fiscal/invoices',
    {
      schema: {
        body: Type.Object(
          {
            tenantId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            locationId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            orderId: Type.String({ minLength: 1, maxLength: 64 }),
            totalAmountMinor: Type.Integer({ minimum: 0 }),
            items: Type.Array(
              Type.Object(
                {
                  name: Type.String({ minLength: 1, maxLength: 200 }),
                  taxLabel: Type.String({ minLength: 1, maxLength: 16 }),
                  totalAmountMinor: Type.Integer({ minimum: 0 }),
                  unitPriceMinor: Type.Integer({ minimum: 0 }),
                  quantity: Type.Number({ exclusiveMinimum: 0 }),
                },
                { additionalProperties: false }
              ),
              { minItems: 1, maxItems: 500 }
            ),
            payments: Type.Array(
              Type.Object(
                {
                  amountMinor: Type.Integer({ minimum: 0 }),
                  paymentType: Type.Union(PAYMENT_TYPES.map((t) => Type.Literal(t))),
                },
                { additionalProperties: false }
              ),
              { minItems: 1, maxItems: 20 }
            ),
            transactionType: Type.Optional(
              Type.Union([Type.Literal('Sale'), Type.Literal('Refund')])
            ),
            invoiceType: Type.Optional(
              Type.Union([
                Type.Literal('Normal'),
                Type.Literal('Copy'),
                Type.Literal('Advance'),
                Type.Literal('Training'),
                Type.Literal('Proforma'),
              ])
            ),
            cashier: Type.Optional(Type.String({ maxLength: 100 })),
            referentDocumentNumber: Type.Optional(Type.String({ maxLength: 100 })),
            referentDocumentDT: Type.Optional(Type.String({ maxLength: 40 })),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const body = request.body as {
        tenantId?: string;
        locationId?: string;
        orderId: string;
        totalAmountMinor: number;
        items: Array<{
          name: string;
          taxLabel: string;
          totalAmountMinor: number;
          unitPriceMinor: number;
          quantity: number;
        }>;
        payments: Array<{ amountMinor: number; paymentType: PaymentType }>;
        transactionType?: TransactionType;
        invoiceType?: InvoiceType;
        cashier?: string;
        referentDocumentNumber?: string;
        referentDocumentDT?: string;
      };

      const scope = resolveTenantScope(request, reply, body);
      if (!scope) return reply;

      if (
        (body.transactionType === 'Refund' || body.invoiceType === 'Copy') &&
        !body.referentDocumentNumber
      ) {
        return reply
          .status(400)
          .send({ error: 'referentDocumentNumber is required for Refund/Copy' });
      }

      // A split bill reaches this route as several tenders. If they do not add up to the
      // invoice total the PFR either refuses the receipt or signs one whose tenders contradict
      // its own total (e.g. cash change fiscalized as revenue) — so refuse it here, before a
      // fiscal_documents row or an outbox event exists for it.
      const paymentsSumMinor = body.payments.reduce((sum, p) => sum + p.amountMinor, 0);
      if (paymentsSumMinor !== body.totalAmountMinor) {
        return reply.status(400).send({
          error: `Zbir plaćanja (${paymentsSumMinor}) ne odgovara ukupnom iznosu računa (${body.totalAmountMinor})`,
          code: 'PAYMENTS_TOTAL_MISMATCH',
        });
      }

      // The same rule for the item lines: a receipt whose lines add up to something other than
      // its total is inconsistent on its face. This caught the removed-item case (final review
      // C1) where the tenders matched a stale total while the lines had already dropped the item.
      const itemsSumMinor = body.items.reduce((sum, i) => sum + i.totalAmountMinor, 0);
      if (itemsSumMinor !== body.totalAmountMinor) {
        return reply.status(400).send({
          error: `Zbir stavki (${itemsSumMinor}) ne odgovara ukupnom iznosu računa (${body.totalAmountMinor})`,
          code: 'ITEMS_TOTAL_MISMATCH',
        });
      }

      try {
        const document = await fiscalService.issue({
          tenantId: scope.tenantId,
          locationId: scope.locationId,
          orderId: body.orderId,
          totalAmountMinor: body.totalAmountMinor,
          items: body.items,
          payments: body.payments,
          transactionType: body.transactionType,
          invoiceType: body.invoiceType,
          cashier: body.cashier,
          referentDocumentNumber: body.referentDocumentNumber,
          referentDocumentDT: body.referentDocumentDT,
        });
        const status = document.status === 'succeeded' ? 201 : 202;
        return reply.status(status).send({ document });
      } catch (error) {
        logger.error({ err: error }, 'Failed to issue fiscal document');
        return reply.status(500).send({ error: 'Failed to issue fiscal document' });
      }
    }
  );

  gateway.get(
    '/fiscal/invoices/:id',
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
      const document = fiscalService.getById(id);
      // Cross-tenant documents 404 rather than 403: a fiscal invoice number is legally
      // sensitive and this route must not confirm that another tenant's document exists.
      if (!document || document.tenant_id !== request.tenantId) {
        return reply.status(404).send({ error: 'Fiscal document not found' });
      }
      return reply.send({ document });
    }
  );

  gateway.get(
    '/fiscal/profiles',
    {
      schema: {
        querystring: Type.Object(
          {
            tenantId: Type.Optional(Type.String({ maxLength: 64 })),
            locationId: Type.Optional(Type.String({ maxLength: 64 })),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const query = request.query as { tenantId?: string; locationId?: string };
      const scope = resolveTenantScope(request, reply, query);
      if (!scope) return reply;

      // Always tenant-scoped. The un-scoped `listProfiles()` branch (no tenant) returned every
      // location's fiscal configuration to any caller.
      const profiles = fiscalService.listProfiles(scope.tenantId, scope.locationId);
      const active = profiles.find((p) => p.active === 1) ?? profiles[0];

      return reply.send({
        profiles,
        // The authoritative compliance mode for this location, INCLUDING the unconfigured case
        // (no profile row at all) -- which is 'required', not 'optional'. Clients must prefer
        // this field over re-deriving a default from an empty `profiles` array.
        effectiveComplianceMode: active?.fiscal_compliance_mode ?? DEFAULT_COMPLIANCE_MODE,
      });
    }
  );

  gateway.post(
    '/fiscal/profiles',
    {
      schema: {
        body: Type.Object(
          {
            id: Type.String({ minLength: 1, maxLength: 64 }),
            tenantId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            locationId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            provider: Type.Optional(Type.Union([Type.Literal('mock'), Type.Literal('http')])),
            baseUrl: Type.Optional(Type.String({ maxLength: 500 })),
            /**
             * The NAME of an environment variable that holds the real API key -- e.g.
             * "FISCAL_PROFILE_<id>_API_KEY". This endpoint never accepts or persists the raw
             * key value itself (Phase 5 spec §49-51 "Bez raw secret vrednosti u business
             * bazi"). The operator must set that environment variable on the gateway host.
             */
            apiKeyRef: Type.Optional(Type.String({ maxLength: 200 })),
            pfrType: Type.Optional(Type.Union([Type.Literal('LPFR'), Type.Literal('VPFR')])),
            businessName: Type.Optional(Type.String({ maxLength: 200 })),
            tin: Type.Optional(Type.String({ maxLength: 32 })),
            active: Type.Optional(Type.Boolean()),
            fiscalComplianceMode: Type.Optional(
              Type.Union(FISCAL_COMPLIANCE_MODES.map((m) => Type.Literal(m)))
            ),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const body = request.body as {
        id: string;
        tenantId?: string;
        locationId?: string;
        provider?: 'mock' | 'http';
        baseUrl?: string;
        apiKeyRef?: string;
        pfrType?: 'LPFR' | 'VPFR';
        businessName?: string;
        tin?: string;
        active?: boolean;
        fiscalComplianceMode?: FiscalComplianceMode;
      };

      const scope = resolveTenantScope(request, reply, body);
      if (!scope) return reply;

      if (body.provider === 'http' && (!body.baseUrl || !body.apiKeyRef)) {
        return reply.status(400).send({
          error:
            'baseUrl and apiKeyRef are required for the http provider. apiKeyRef must be the name of an ' +
            'environment variable holding the real key (e.g. "FISCAL_PROFILE_<id>_API_KEY") -- set that ' +
            'variable on the gateway host yourself; the raw key is never accepted by this endpoint.',
        });
      }

      const mode = body.fiscalComplianceMode ?? DEFAULT_COMPLIANCE_MODE;

      const profile = fiscalService.upsertProfile({
        id: body.id,
        tenant_id: scope.tenantId,
        location_id: scope.locationId,
        provider: body.provider ?? 'mock',
        base_url: body.baseUrl ?? null,
        api_key_ref: body.apiKeyRef ?? null,
        pfr_type: body.pfrType ?? 'LPFR',
        business_name: body.businessName ?? null,
        tin: body.tin ?? null,
        active: body.active === false ? 0 : 1,
        fiscal_compliance_mode: mode,
      });

      logger.info(
        {
          profileId: profile.id,
          provider: profile.provider,
          deviceId: request.device?.id,
          fiscalComplianceMode: mode,
        },
        'Fiscal profile registered'
      );
      if (mode !== 'required') {
        // Downgrading a location out of fail-closed fiscalization is a legally significant act.
        logger.warn(
          { profileId: profile.id, fiscalComplianceMode: mode, deviceId: request.device?.id },
          'Fiscal compliance mode set BELOW required for this location'
        );
      }

      return reply.status(201).send({ profile });
    }
  );
}
