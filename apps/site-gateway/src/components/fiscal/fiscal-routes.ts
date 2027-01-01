import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { Logger } from '../../core/logger.js';
import { resolveTenantScope } from '../../core/device-auth.js';
import {
  requireEmployeePermission,
  requireStornoApproval,
  type EmployeeAssertionVerifier,
} from '../../core/employee-assertion.js';
import { plainExpiryField } from '../lock-body.js';
import {
  FiscalLockedError,
  FiscalLockStateUnknownError,
  FiscalProfileConflictError,
  FiscalProfileOwnershipError,
  isFiscalApiKeyRef,
  isPlainHttpUrl,
  type FiscalizationService,
} from './fiscalization.service.js';
import {
  checkInvoiceInput,
  DEFAULT_COMPLIANCE_MODE,
  FISCAL_COMPLIANCE_MODES,
  PAYMENT_TYPES,
} from '@platform/fiscal-rs';
import type { InvoiceType, TransactionType, PaymentType, FiscalComplianceMode } from './types.js';
import { ReceiptModeError, type ReceiptModeService } from './receipt-mode.service.js';

const PROFILE_CHANGED = {
  code: 'FISCAL_PROFILE_CHANGED',
  error: 'Fiskalni profil je izmenjen u međuvremenu. Učitajte ga ponovo pre čuvanja.',
};

/**
 * Fiscalization HTTP surface (Phase 5).
 *
 *   POST /fiscal/invoices          issue (or return existing) fiscal document for an order;
 *                                  400 PAYMENTS_TOTAL_MISMATCH when the tenders do not sum to the total
 *                                  400 ITEMS_TOTAL_MISMATCH when the item lines do not sum to it
 *   GET  /fiscal/invoices?orderId  documents of one order (with refundedBy)
 *   GET  /fiscal/invoices?limit    recent documents of the till location, newest first (max 100)
 *   POST /fiscal/invoices/:id/refund  full storno built from the stored original
 *   POST /fiscal/invoices/:id/copy    Copy of a Normal Sale/Refund (30 s dedupe)
 *   GET  /fiscal/invoices/:id      document status
 *   GET  /fiscal/profiles          list configured fiscal profiles (includes fiscal_compliance_mode)
 *   POST /fiscal/profiles          register/update a fiscal profile (accepts apiKeyRef, never a raw key)
 *   PATCH /fiscal/profiles         update only the storno approval threshold
 *
 * SECURITY: every route here is behind the device-auth hook (core/device-auth.ts) and tenant-
 * scoped to the authenticated device. `POST /fiscal/profiles` was previously reachable by
 * anyone on the LAN, who could therefore point a location's `provider` at 'mock' and have the
 * gateway hand out fake MOCK- invoice numbers for real sales, or set
 * `fiscalComplianceMode: 'disabled'` to stop fiscalizing entirely.
 */

export function registerFiscalRoutes(
  gateway: FastifyInstance,
  fiscalService: FiscalizationService,
  logger: Logger,
  employeeAuth: EmployeeAssertionVerifier,
  options: { splitByItem?: boolean; receiptMode?: ReceiptModeService } = {}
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
            // B3 skeleton: one per-guest receipt of a split bill. Shape only; see below.
            split: Type.Optional(
              Type.Object(
                {
                  index: Type.Integer({ minimum: 1, maximum: 50 }),
                  count: Type.Integer({ minimum: 2, maximum: 50 }),
                },
                { additionalProperties: false }
              )
            ),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const body = request.body as {
        split?: { index: number; count: number };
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

      // Split receipts are not issued by this gateway yet. Without the flag the field is refused as
      // it always was (the old schema rejected unknown fields); with it the shape is accepted and
      // still nothing is issued, so no document and no outbox event can come out of a split.
      if (body.split) {
        if (!options.splitByItem) {
          return reply.status(409).send({
            error: 'Podela računa po gostu nije uključena na ovom gateway-u.',
            code: 'SPLIT_BY_ITEM_DISABLED',
          });
        }
        if (body.split.index > body.split.count) {
          return reply.status(400).send({
            error: `Redni broj računa (${body.split.index}) je veći od broja računa (${body.split.count}).`,
            code: 'SPLIT_INDEX_OUT_OF_RANGE',
          });
        }
        return reply.status(501).send({
          error:
            'Izdavanje računa po gostu još nije podržano; čeka se odgovor računovođe. Nijedan račun nije izdat.',
          code: 'SPLIT_BY_ITEM_NOT_IMPLEMENTED',
        });
      }

      // The checks and their order (referent, payments, items) live in the package; the status
      // and the Serbian bodies stay here. A split bill reaches this route as several tenders:
      // refuse an invoice whose tenders or lines do not add up before a fiscal_documents row or
      // an outbox event exists for it.
      const failure = checkInvoiceInput(body);
      if (failure) {
        if (failure.code === 'REFERENT_DOCUMENT_REQUIRED') {
          return reply
            .status(400)
            .send({ error: 'referentDocumentNumber is required for Refund/Copy' });
        }
        if (failure.code === 'PAYMENTS_TOTAL_MISMATCH') {
          return reply.status(400).send({
            error: `Zbir plaćanja (${failure.sumMinor}) ne odgovara ukupnom iznosu računa (${failure.totalMinor})`,
            code: 'PAYMENTS_TOTAL_MISMATCH',
          });
        }
        return reply.status(400).send({
          error: `Zbir stavki (${failure.sumMinor}) ne odgovara ukupnom iznosu računa (${failure.totalMinor})`,
          code: 'ITEMS_TOTAL_MISMATCH',
        });
      }

      // Refund and Copy are built by the gateway from the stored original, behind an employee
      // assertion. Issuing them here would let a device with only its credential storno a sale
      // with amounts of its choosing, around pos.payments.refund / pos.fiscal.copy.
      if (body.transactionType === 'Refund') {
        return reply.status(409).send({
          error: 'Storno se izdaje samo preko /fiscal/invoices/:id/refund.',
          code: 'USE_REFUND_ROUTE',
        });
      }
      if (body.invoiceType === 'Copy') {
        return reply.status(409).send({
          error: 'Kopija se izdaje samo preko /fiscal/invoices/:id/copy.',
          code: 'USE_COPY_ROUTE',
        });
      }
      // advance: is the gateway's own key namespace for Advances (see orderKeyFor).
      if (body.invoiceType !== 'Advance' && body.orderId.startsWith('advance:')) {
        return reply.status(400).send({
          error: 'Identifikator porudžbine ne sme počinjati sa "advance:".',
          code: 'ORDER_ID_RESERVED',
        });
      }

      // A bill closed as non-fiscal is not fiscalised afterwards through another door.
      try {
        options.receiptMode?.assertNotClosedNonFiscal(scope, body.orderId);
      } catch (error) {
        if (error instanceof ReceiptModeError) {
          return reply.status(409).send({ error: error.message, code: error.code });
        }
        throw error;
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
        if (error instanceof FiscalLockStateUnknownError) {
          // Not a refusal: the lock state could not be read right now (a restart with a slow cloud
          // check). The sale is not decided, so tell the till to ask again, not that it is refused.
          return reply.status(503).header('retry-after', '5').send({
            error: 'LockStateUnknown',
            message:
              'Stanje zaključavanja se trenutno ne može proveriti; pokušajte ponovo za nekoliko sekundi.',
            retryAfter: 5,
          });
        }
        if (error instanceof FiscalLockedError) {
          return reply.status(423).send({
            error: 'Locked',
            message:
              'Gateway je zaključan; novi fiskalni dokument se ne izdaje. Samo već prihvaćen račun dobija fiskalni račun.',
            reasonCode: error.reasonCode,
            ...plainExpiryField(error),
            requestedAction: 'create_fiscal',
          });
        }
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

  // Documents of one order, so the till can find the original without knowing invoice numbers;
  // without orderId, the location's most recent documents (bounded) for the recent-receipts screen.
  gateway.get(
    '/fiscal/invoices',
    {
      schema: {
        querystring: Type.Object(
          {
            orderId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const scope = resolveTenantScope(request, reply, {});
      if (!scope) return reply;
      const { orderId, limit } = request.query as { orderId?: string; limit?: number };
      return reply.send({
        documents: orderId
          ? fiscalService.listByOrder(scope, orderId)
          : fiscalService.listRecent(scope, limit ?? 50),
      });
    }
  );

  // Real bills the till closed but never fiscalised (it crashed or lost power between the payment
  // and POST /fiscal/invoices), older than a few minutes. Read-only: nothing is issued here; the
  // till or "Upravljanje lokalom" offers a button per bill, so no receipt is ever issued twice by
  // a retry. Scoped by tenant and location.
  gateway.get(
    '/fiscal/unfiscalized',
    {
      schema: {
        querystring: Type.Object(
          { olderThanMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 1440 })) },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const scope = resolveTenantScope(request, reply, {});
      if (!scope) return reply;
      const { olderThanMinutes } = request.query as { olderThanMinutes?: number };
      return reply.send({ bills: fiscalService.listUnfiscalized(scope, olderThanMinutes ?? 5) });
    }
  );

  // The till's PFR-outage banner: how many accepted documents of THIS location still wait to be
  // sent, how many gave up, and whether the queue counts as degraded. Counts only; no document
  // content and no PFR message (lastError is a category). Scoped by tenant and location in SQL.
  gateway.get('/fiscal/queue', async (request, reply) => {
    const scope = resolveTenantScope(request, reply, {});
    if (!scope) return reply;
    return reply.send(fiscalService.queueStatus(scope));
  });

  // A receipt that gave up (failed_terminal) goes back in the queue on a person's say-so: the
  // refund permission AND a supervisor's approval every time (it is rare, and a wrong resend of an
  // already-issued receipt is a duplicate on the books). Same document, same RequestId; the worker
  // sends it. Cross-tenant and cross-location ids 404 like the routes below.
  gateway.post(
    '/fiscal/invoices/:id/resend',
    {
      schema: {
        params: Type.Object(
          { id: Type.String({ minLength: 1, maxLength: 64 }) },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const scope = resolveTenantScope(request, reply, {});
      if (!scope) return reply;
      const employee = requireEmployeePermission(
        request,
        reply,
        employeeAuth,
        'pos.payments.refund'
      );
      if (!employee) return reply;
      const { id } = request.params as { id: string };
      // A document outside this scope must answer 404 before any approval prompt reveals it exists.
      if (!fiscalService.getScoped(scope, id)) {
        return reply.status(404).send({ error: 'Fiscal document not found' });
      }
      const approver = requireStornoApproval(
        request,
        reply,
        employeeAuth,
        id,
        employee.employeeId,
        'ponovno slanje ovog računa'
      );
      if (!approver) return reply;
      try {
        const result = fiscalService.resend(scope, id, {
          employeeId: employee.employeeId,
          assertion: employee.assertion,
          approval: approver,
        });
        if (result.kind === 'not_found') {
          return reply.status(404).send({ error: 'Fiscal document not found' });
        }
        if (result.kind === 'refused') {
          return reply.status(409).send({ error: result.message, code: result.code });
        }
        return reply.status(202).send({ document: result.document });
      } catch (error) {
        logger.error({ err: error }, 'Failed to resend fiscal document');
        return reply.status(500).send({ error: 'Failed to resend fiscal document' });
      }
    }
  );

  // Refund and Copy are built by the gateway from the stored original; the till sends no body.
  // Cross-tenant and cross-location ids 404 (never 403) like GET /fiscal/invoices/:id; a document
  // that exists but cannot be refunded/copied is a 409 with a Serbian reason and a stable code.
  for (const action of ['refund', 'copy'] as const) {
    gateway.post(
      `/fiscal/invoices/:id/${action}`,
      {
        schema: {
          params: Type.Object(
            { id: Type.String({ minLength: 1, maxLength: 64 }) },
            { additionalProperties: false }
          ),
        },
      },
      async (request, reply) => {
        const scope = resolveTenantScope(request, reply, {});
        if (!scope) return reply;
        // The device is not the employee: a cloud-signed assertion holding the permission is
        // required, as for voids. The recorded employee is the asserted one.
        const employee = requireEmployeePermission(
          request,
          reply,
          employeeAuth,
          action === 'refund' ? 'pos.payments.refund' : 'pos.fiscal.copy'
        );
        if (!employee) return reply;
        const { id } = request.params as { id: string };
        // A storno above the location's threshold also needs a supervisor's one-time approval,
        // checked AFTER the cashier and BEFORE anything is issued. A document outside this scope
        // is not 'required' here, so it still answers 404 below.
        let approval: { approverId: string; assertion: string } | undefined;
        if (action === 'refund' && fiscalService.stornoApprovalRequired(scope, id)) {
          const approver = requireStornoApproval(
            request,
            reply,
            employeeAuth,
            id,
            employee.employeeId
          );
          if (!approver) return reply;
          approval = approver;
        }
        const acting = { employeeId: employee.employeeId, assertion: employee.assertion, approval };
        try {
          const result =
            action === 'refund'
              ? await fiscalService.refund(scope, id, acting)
              : await fiscalService.copy(scope, id, acting);
          if (result.kind === 'not_found') {
            return reply.status(404).send({ error: 'Fiscal document not found' });
          }
          if (result.kind === 'refused') {
            return reply.status(409).send({
              error: result.message,
              code: result.code,
              ...(result.refundedBy ? { refundedBy: result.refundedBy } : {}),
            });
          }
          // A document that already failed for good is not "accepted": say so, with the reason.
          if (result.document.status === 'failed_terminal') {
            return reply.status(422).send({
              error:
                action === 'refund'
                  ? 'Storno nije izdat. Obavestite supervizora.'
                  : 'Kopija nije izdata. Obavestite supervizora.',
              code: action === 'refund' ? 'REFUND_FAILED' : 'COPY_FAILED',
              document: result.document,
            });
          }
          const status = result.document.status === 'succeeded' ? 201 : 202;
          return reply.status(status).send({ document: result.document });
        } catch (error) {
          logger.error({ err: error }, `Failed to ${action} fiscal document`);
          return reply.status(500).send({ error: `Failed to ${action} fiscal document` });
        }
      }
    );
  }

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

      // A query selector can confirm the pairing's location, but cannot supply a missing one.
      const locationId = request.locationId;
      const profiles = fiscalService.listProfiles(scope.tenantId, locationId);
      const active = locationId ? fiscalService.getActiveProfile(scope.tenantId, locationId) : null;
      // Legacy locations can have multiple active profiles. Report the closing payment's policy
      // while keeping the profile ID and threshold tied to issuance. The list has policy order.
      const complianceMode = locationId
        ? (options.receiptMode?.complianceMode({ tenantId: scope.tenantId, locationId }) ??
          profiles.find((profile) => profile.active === 1)?.fiscal_compliance_mode)
        : undefined;

      return reply.header('Cache-Control', 'no-store').send({
        locationId: locationId ?? null,
        profiles,
        effectiveProfileId: active?.id ?? null,
        // The authoritative compliance mode for this location, INCLUDING the unconfigured case
        // (no profile row at all) -- which is 'required', not 'optional'. Clients must prefer
        // this field over re-deriving a default from an empty `profiles` array.
        effectiveComplianceMode: complianceMode ?? DEFAULT_COMPLIANCE_MODE,
        // The effective approval threshold, fail-closed like the mode: no profile means 0, i.e.
        // every storno needs a supervisor. The till reads this to decide whether to ask for a PIN.
        stornoApprovalThresholdMinor: active?.storno_approval_threshold_minor ?? 0,
      });
    }
  );

  gateway.patch(
    '/fiscal/profiles',
    {
      schema: {
        body: Type.Object(
          {
            id: Type.String({ minLength: 1, maxLength: 64 }),
            expectedUpdatedAt: Type.String({ minLength: 1, maxLength: 64 }),
            tenantId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            locationId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            stornoApprovalThresholdMinor: Type.Integer({ minimum: 0, maximum: 2_147_483_647 }),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const body = request.body as {
        id: string;
        expectedUpdatedAt: string;
        tenantId?: string;
        locationId?: string;
        stornoApprovalThresholdMinor: number;
      };
      const scope = resolveTenantScope(request, reply, body);
      if (!scope) return reply;
      const manager = requireEmployeePermission(request, reply, employeeAuth, 'settings.manage');
      if (!manager) return reply;

      try {
        const profile = fiscalService.changeProfileThreshold(
          scope.tenantId,
          request.locationId ?? '',
          body.id,
          body.expectedUpdatedAt,
          body.stornoApprovalThresholdMinor,
          { employeeId: manager.employeeId, deviceId: request.device?.id }
        );
        return reply.send({ profile });
      } catch (error) {
        if (error instanceof FiscalProfileConflictError) {
          return reply.status(409).send(PROFILE_CHANGED);
        }
        throw error;
      }
    }
  );

  gateway.post(
    '/fiscal/profiles',
    {
      schema: {
        body: Type.Object(
          {
            id: Type.String({ minLength: 1, maxLength: 64 }),
            // null means the till found no profile for this location. Older callers omit it.
            expectedUpdatedAt: Type.Optional(
              Type.Union([Type.String({ minLength: 1, maxLength: 64 }), Type.Null()])
            ),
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
            // A storno above this many minor units needs a supervisor's approval; omitted keeps the
            // stored value (0 = always, the default). Capped at int32 like every amount here.
            stornoApprovalThresholdMinor: Type.Optional(
              Type.Integer({ minimum: 0, maximum: 2_147_483_647 })
            ),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const body = request.body as {
        id: string;
        expectedUpdatedAt?: string | null;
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
        stornoApprovalThresholdMinor?: number;
      };

      const scope = resolveTenantScope(request, reply, body);
      if (!scope) return reply;

      // The device credential only proves WHICH till is calling. Every field here is sensitive
      // (provider/baseUrl/apiKeyRef pick who receives fiscal data, the compliance mode can switch
      // fiscalization off, the storno threshold can switch the supervisor's approval off), so a
      // cloud-signed assertion of a manager or owner is required, as for approving a device.
      const manager = requireEmployeePermission(request, reply, employeeAuth, 'settings.manage');
      if (!manager) return reply;

      // What is written here is kept as typed, in the profile and in its change record, so it is
      // checked on the way in. The messages never repeat the value: a pasted key would end up in the
      // response and in the client's logs.
      if (body.apiKeyRef !== undefined && !isFiscalApiKeyRef(body.apiKeyRef)) {
        return reply.status(400).send({
          code: 'API_KEY_REF_INVALID',
          error:
            'apiKeyRef mora biti IME promenljive okruženja (velika slova, cifre i donja crta, npr. ' +
            'FISCAL_PFR_API_KEY), nikad sam ključ. Ključ postavite na računaru gateway-a.',
        });
      }
      if (body.baseUrl !== undefined && !isPlainHttpUrl(body.baseUrl)) {
        return reply.status(400).send({
          code: 'BASE_URL_INVALID',
          error:
            'baseUrl mora biti http ili https adresa uređaja, bez korisnika i lozinke u adresi.',
        });
      }

      // Second line of defence behind the cloud's own 409: a demo location never gets a profile
      // that points at a real provider, even if the cloud check was bypassed.
      if (body.provider === 'http' && fiscalService.isKnownDemo()) {
        return reply.status(409).send({
          code: 'DEMO_NO_REAL_FISCAL',
          error: 'Demo lokacija ne sme da koristi pravi fiskalni provajder.',
        });
      }

      if (body.provider === 'http' && (!body.baseUrl || !body.apiKeyRef)) {
        return reply.status(400).send({
          error:
            'baseUrl and apiKeyRef are required for the http provider. apiKeyRef must be the name of an ' +
            'environment variable holding the real key (e.g. "FISCAL_PROFILE_<id>_API_KEY") -- set that ' +
            'variable on the gateway host yourself; the raw key is never accepted by this endpoint.',
        });
      }

      const mode = body.fiscalComplianceMode ?? DEFAULT_COMPLIANCE_MODE;
      let profile;
      let before;
      try {
        // The change and its record (who, from which till, before and after) are one transaction.
        ({ profile, before } = fiscalService.changeProfile(
          {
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
            storno_approval_threshold_minor: body.stornoApprovalThresholdMinor,
          },
          { employeeId: manager.employeeId, deviceId: request.device?.id },
          body.expectedUpdatedAt
        ));
      } catch (error) {
        if (error instanceof FiscalProfileConflictError) {
          return reply.status(409).send(PROFILE_CHANGED);
        }
        if (error instanceof FiscalProfileOwnershipError) {
          logger.warn(
            { profileId: body.id, employeeId: manager.employeeId, deviceId: request.device?.id },
            'Fiscal profile write refused: id belongs to another tenant or location'
          );
          return reply.status(409).send({ error: 'Profil sa ovim ID-jem pripada drugom lokalu.' });
        }
        throw error;
      }

      // Audit: who (the asserted employee, not the till), from which till, what changed. Secrets
      // are never logged (apiKeyRef is a variable NAME). Stable message key: the owner greps it.
      logger.warn(
        {
          audit: 'fiscal_profile_changed',
          profileId: profile.id,
          tenantId: scope.tenantId,
          locationId: scope.locationId,
          employeeId: manager.employeeId,
          deviceId: request.device?.id,
          created: !before,
          provider: { from: before?.provider ?? null, to: profile.provider },
          fiscalComplianceMode: { from: before?.fiscal_compliance_mode ?? null, to: mode },
          active: { from: before?.active ?? null, to: profile.active },
          stornoApprovalThresholdMinor: {
            from: before?.storno_approval_threshold_minor ?? null,
            to: profile.storno_approval_threshold_minor,
          },
        },
        'Fiscal profile changed'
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
