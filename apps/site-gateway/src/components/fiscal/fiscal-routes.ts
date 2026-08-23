import type { FastifyInstance } from 'fastify';
import type { Logger } from '../../core/logger.js';
import type { FiscalizationService } from './fiscalization.service.js';
import type { InvoiceType, TransactionType, PaymentType, FiscalComplianceMode } from './types.js';

/**
 * Fiscalization HTTP surface (Phase 5).
 *
 *   POST /fiscal/invoices          issue (or return existing) fiscal document for an order
 *   GET  /fiscal/invoices/:id      document status
 *   GET  /fiscal/profiles          list configured fiscal profiles (includes fiscal_compliance_mode)
 *   POST /fiscal/profiles          register/update a fiscal profile (accepts apiKeyRef, never a raw key)
 */
export function registerFiscalRoutes(
  gateway: FastifyInstance,
  fiscalService: FiscalizationService,
  logger: Logger
): void {
  gateway.post('/fiscal/invoices', async (request, reply) => {
    const body = request.body as {
      tenantId?: string;
      locationId?: string;
      orderId?: string;
      totalAmountMinor?: number;
      items?: Array<{
        name: string;
        taxLabel: string;
        totalAmountMinor: number;
        unitPriceMinor: number;
        quantity: number;
      }>;
      payments?: Array<{ amountMinor: number; paymentType: PaymentType }>;
      transactionType?: TransactionType;
      invoiceType?: InvoiceType;
      cashier?: string;
      referentDocumentNumber?: string;
      referentDocumentDT?: string;
    };

    if (
      !body?.orderId ||
      typeof body.totalAmountMinor !== 'number' ||
      !Array.isArray(body.items) ||
      body.items.length === 0 ||
      !Array.isArray(body.payments) ||
      body.payments.length === 0
    ) {
      return reply
        .status(400)
        .send({ error: 'orderId, totalAmountMinor, items[] and payments[] are required' });
    }

    if (
      (body.transactionType === 'Refund' || body.invoiceType === 'Copy') &&
      !body.referentDocumentNumber
    ) {
      return reply
        .status(400)
        .send({ error: 'referentDocumentNumber is required for Refund/Copy' });
    }

    try {
      const document = await fiscalService.issue({
        tenantId: body.tenantId,
        locationId: body.locationId,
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
  });

  gateway.get('/fiscal/invoices/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const document = fiscalService.getById(id);
    if (!document) {
      return reply.status(404).send({ error: 'Fiscal document not found' });
    }
    return reply.send({ document });
  });

  gateway.get('/fiscal/profiles', async (request, reply) => {
    const { tenantId, locationId } = request.query as { tenantId?: string; locationId?: string };
    const profiles = fiscalService.listProfiles(tenantId, locationId);
    return reply.send({ profiles });
  });

  gateway.post('/fiscal/profiles', async (request, reply) => {
    const body = request.body as {
      id?: string;
      tenantId?: string;
      locationId?: string;
      provider?: 'mock' | 'http';
      baseUrl?: string;
      /**
       * The NAME of an environment variable that holds the real API key -- e.g.
       * "FISCAL_PROFILE_<id>_API_KEY". This endpoint never accepts or persists the raw key
       * value itself (Phase 5 spec §49-51 "Bez raw secret vrednosti u business bazi"). The
       * operator must set that environment variable on the gateway host themselves.
       */
      apiKeyRef?: string;
      pfrType?: 'LPFR' | 'VPFR';
      businessName?: string;
      tin?: string;
      active?: boolean;
      fiscalComplianceMode?: FiscalComplianceMode;
    };

    if (!body?.id) {
      return reply.status(400).send({ error: 'id is required' });
    }
    if (body.provider === 'http' && (!body.baseUrl || !body.apiKeyRef)) {
      return reply.status(400).send({
        error:
          'baseUrl and apiKeyRef are required for the http provider. apiKeyRef must be the name of an ' +
          'environment variable holding the real key (e.g. "FISCAL_PROFILE_<id>_API_KEY") -- set that ' +
          'variable on the gateway host yourself; the raw key is never accepted by this endpoint.',
      });
    }
    if (
      body.fiscalComplianceMode !== undefined &&
      !['required', 'optional', 'disabled'].includes(body.fiscalComplianceMode)
    ) {
      return reply
        .status(400)
        .send({ error: 'fiscalComplianceMode must be one of required|optional|disabled' });
    }

    const profile = fiscalService.upsertProfile({
      id: body.id,
      tenant_id: body.tenantId ?? '',
      location_id: body.locationId ?? '',
      provider: body.provider ?? 'mock',
      base_url: body.baseUrl ?? null,
      api_key_ref: body.apiKeyRef ?? null,
      pfr_type: body.pfrType ?? 'LPFR',
      business_name: body.businessName ?? null,
      tin: body.tin ?? null,
      active: body.active === false ? 0 : 1,
      fiscal_compliance_mode: body.fiscalComplianceMode ?? 'optional',
    });

    logger.info({ profileId: profile.id, provider: profile.provider }, 'Fiscal profile registered');

    return reply.status(201).send({ profile });
  });
}
