import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { InventoryService } from '../inventory/inventory.service';
import { SYNC_UUID_RE } from '../sync/sync.dto';

/**
 * What applying a gateway fiscal event did. SyncService maps it onto the transport outcomes:
 * `refused` throws (403 tenant / 422 location, audited), `rejected` is recorded as a rejected
 * inbox event (200, audited, never retried), the rest are normal acknowledgements.
 */
export type FiscalMirrorResult =
  | { result: 'stored' | 'unchanged' }
  | { result: 'rejected'; reason: string }
  | {
      result: 'refused';
      code: 'SYNC_EVENT_TENANT_MISMATCH' | 'SYNC_EVENT_LOCATION_MISMATCH';
      reason: string;
    };

export const FISCAL_EVENT_TYPES = ['fiscal.document.created', 'fiscal.document.failed'] as const;

const INVOICE_TYPES = ['Normal', 'Copy', 'Advance', 'Training', 'Proforma'];
const TRANSACTION_TYPES = ['Sale', 'Refund'];
const PAYMENT_TYPES = ['Cash', 'Card', 'WireTransfer', 'Check', 'Voucher', 'Other'];
const INT4_MAX = 2_147_483_647;

/**
 * The tender list, or null when absent or malformed. null means "unknown", which the till reads
 * as "do not assume cash": a list that does not match the gateway's exact shape is never stored
 * half-understood (a renamed amount key would otherwise look like a real, empty-valued tender).
 */
function normalizeTender(value: unknown): { paymentType: string; amountMinor: number }[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const out: { paymentType: string; amountMinor: number }[] = [];
  for (const line of value) {
    const l = line as { paymentType?: unknown; amountMinor?: unknown } | null;
    if (
      !l ||
      typeof l.paymentType !== 'string' ||
      !PAYMENT_TYPES.includes(l.paymentType) ||
      typeof l.amountMinor !== 'number' ||
      !Number.isInteger(l.amountMinor) ||
      l.amountMinor < 0
    ) {
      return null;
    }
    out.push({ paymentType: l.paymentType, amountMinor: l.amountMinor });
  }
  return out;
}

type Parsed = typeof schema.fiscalDocuments.$inferInsert;
const rejected = (reason: string): FiscalMirrorResult => ({ result: 'rejected', reason });

/** A timestamp the gateway sent, or null when it is absent; throws a reason for a bad one. */
function parseDate(value: unknown, field: string): Date | null {
  if (value === undefined || value === null || value === '') return null;
  const d = new Date(value as string);
  if (typeof value !== 'string' || Number.isNaN(d.getTime()))
    throw new Error(`${field} is not a date`);
  return d;
}

/** The gateway stores JSON columns as strings; accept either form. */
function parseJson(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function optString(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > max)
    throw new Error(`${field} is not a string of at most ${max} characters`);
  return value;
}

/**
 * Cloud read model of the documents a Site Gateway issued (spec
 * 2026-12-08-fiscal-mirror-and-refund-flows-design.md, part A). The gateway owns the document;
 * this only mirrors what an owner report needs, and never invents or overwrites a fiscal fact.
 *
 * Idempotency: UNIQUE (tenant_id, gateway_document_id) plus `ON CONFLICT DO NOTHING`, so a
 * replay cannot create a second row. Effects run on every delivery including replays (see
 * SyncService.ingestEvent), which is why nothing here may be a read-then-write.
 */
@Injectable()
export class FiscalMirrorService {
  // inventory is optional so the mirror stays constructible without stock (unit specs).
  constructor(
    @Inject('DRIZZLE_DB') private readonly db: any,
    @Optional() private readonly inventory?: InventoryService
  ) {}

  /**
   * @param tenantId tenant of the AUTHENTICATED device; `payload.tenant_id` is only checked
   *   against it, never used.
   * @param deviceLocationId the device's bound location, when it has one.
   */
  async apply(
    tenantId: string,
    eventType: string,
    payload: Record<string, unknown>,
    deviceLocationId?: string,
    occurredAt?: string
  ): Promise<FiscalMirrorResult> {
    if (!FISCAL_EVENT_TYPES.includes(eventType as (typeof FISCAL_EVENT_TYPES)[number])) {
      return rejected(`unknown fiscal event type ${eventType}`);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return rejected('payload is not an object');
    }
    const succeeded = eventType === 'fiscal.document.created';

    // The gateway's own default tenant_id is '' (it is a single-tenant box until linked). Such a
    // row is refused loudly: there is no safe tenant to file it under, and guessing one from the
    // device would mirror a document the gateway never attributed.
    const claimedTenant = payload.tenant_id;
    if (typeof claimedTenant !== 'string' || !SYNC_UUID_RE.test(claimedTenant)) {
      return rejected(
        'document carries no valid tenant_id (the gateway is not linked to a tenant)'
      );
    }
    if (claimedTenant.toLowerCase() !== tenantId.toLowerCase()) {
      return {
        result: 'refused',
        code: 'SYNC_EVENT_TENANT_MISMATCH',
        reason: 'document tenant differs from the authenticated device tenant',
      };
    }

    const locationId = payload.location_id;
    if (typeof locationId !== 'string' || !SYNC_UUID_RE.test(locationId)) {
      return rejected('location_id is not a UUID');
    }
    if (deviceLocationId && locationId.toLowerCase() !== deviceLocationId.toLowerCase()) {
      return {
        result: 'refused',
        code: 'SYNC_EVENT_LOCATION_MISMATCH',
        reason: 'document location differs from the authenticated device location',
      };
    }

    let row: Parsed;
    try {
      row = this.parse(tenantId, locationId, payload, succeeded, occurredAt);
    } catch (error) {
      return rejected(error instanceof Error ? error.message : String(error));
    }

    // A location of another tenant (or none) must not be filed under this tenant: the FK only
    // proves the location exists, not whose it is, and a missing one would be a 500, i.e. a
    // retry that can never succeed.
    const owned = await this.db
      .select({ id: schema.locations.id })
      .from(schema.locations)
      .where(and(eq(schema.locations.id, locationId), eq(schema.locations.tenantId, tenantId)))
      .limit(1);
    if (owned.length === 0) return rejected('location_id is not a location of this tenant');

    const inserted = await this.db
      .insert(schema.fiscalDocuments)
      .values(row)
      .onConflictDoNothing({
        target: [schema.fiscalDocuments.tenantId, schema.fiscalDocuments.gatewayDocumentId],
      })
      .returning({ id: schema.fiscalDocuments.id });
    const outcome: FiscalMirrorResult =
      inserted.length > 0 ? { result: 'stored' } : await this.reconcile(tenantId, row, succeeded);

    // Effects run on every delivery including replays; the reversal is idempotent by its own claim.
    // A failure here propagates, so the event is retried instead of the refund being lost.
    if (
      (outcome.result === 'stored' || outcome.result === 'unchanged') &&
      succeeded &&
      row.transactionType === 'Refund' &&
      row.orderId &&
      this.inventory
    ) {
      await this.inventory.reverseOrderCogs({
        tenantId,
        orderId: row.orderId,
        refundTotalMinor: row.totalAmountMinor,
        sourceRef: row.gatewayDocumentId,
      });
    }
    return outcome;
  }

  /** The document is already mirrored: decide, without ever changing a fiscal number. */
  private async reconcile(
    tenantId: string,
    incoming: Parsed,
    succeeded: boolean
  ): Promise<FiscalMirrorResult> {
    const existing = await this.findExisting(tenantId, incoming.gatewayDocumentId);
    if (!existing) {
      // Conflict with no visible row: not something a retry-less verdict should cover.
      throw new Error('fiscal mirror conflict without an existing row');
    }

    if (existing.locationId !== incoming.locationId) {
      return rejected('document is already mirrored under another location');
    }

    if (existing.status === 'succeeded') {
      // A later failure never downgrades; a repeat of the same success is the replay it is.
      if (!succeeded) return { result: 'unchanged' };
      return existing.invoiceNumber === incoming.invoiceNumber
        ? { result: 'unchanged' }
        : rejected('a mirrored fiscal invoice number must not change');
    }

    // existing is failed_terminal.
    if (!succeeded) return { result: 'unchanged' };

    // The gateway later fiscalized a document the cloud had seen fail: the claim is the UPDATE
    // itself, conditional on the state we read, so two deliveries cannot both apply it.
    const claimed = await this.db
      .update(schema.fiscalDocuments)
      .set({
        status: 'succeeded',
        // The failure event may have carried less (or a stale order link); the success event is
        // the gateway's final word on these.
        totalAmountMinor: incoming.totalAmountMinor,
        orderId: incoming.orderId,
        orderKey: incoming.orderKey,
        employeeId: incoming.employeeId,
        approvedByEmployeeId: incoming.approvedByEmployeeId,
        invoiceNumber: incoming.invoiceNumber,
        referentDocumentNumber: incoming.referentDocumentNumber,
        sdcDateTime: incoming.sdcDateTime,
        verificationUrl: incoming.verificationUrl,
        taxItems: incoming.taxItems,
        payments: incoming.payments,
        cashier: incoming.cashier,
        issuedAt: incoming.issuedAt,
        lastError: null,
      })
      .where(
        and(
          eq(schema.fiscalDocuments.tenantId, tenantId),
          eq(schema.fiscalDocuments.gatewayDocumentId, incoming.gatewayDocumentId),
          eq(schema.fiscalDocuments.status, 'failed_terminal')
        )
      )
      .returning({ id: schema.fiscalDocuments.id });
    if (claimed.length > 0) return { result: 'stored' };

    // Lost the race to a concurrent delivery: judge against what it wrote.
    const now = await this.findExisting(tenantId, incoming.gatewayDocumentId);
    return now?.status === 'succeeded' && now.invoiceNumber === incoming.invoiceNumber
      ? { result: 'unchanged' }
      : rejected('a mirrored fiscal invoice number must not change');
  }

  private async findExisting(tenantId: string, gatewayDocumentId: string) {
    const rows = await this.db
      .select({
        status: schema.fiscalDocuments.status,
        invoiceNumber: schema.fiscalDocuments.invoiceNumber,
        locationId: schema.fiscalDocuments.locationId,
      })
      .from(schema.fiscalDocuments)
      .where(
        and(
          eq(schema.fiscalDocuments.tenantId, tenantId),
          eq(schema.fiscalDocuments.gatewayDocumentId, gatewayDocumentId)
        )
      )
      .limit(1);
    return rows[0] as
      { status: string; invoiceNumber: string | null; locationId: string } | undefined;
  }

  /** Throws a human-readable reason for anything the table could not hold. */
  private parse(
    tenantId: string,
    locationId: string,
    p: Record<string, unknown>,
    succeeded: boolean,
    occurredAt?: string
  ): Parsed {
    const id = p.id;
    if (typeof id !== 'string' || id.length === 0 || id.length > 64) {
      throw new Error('gateway document id is missing or longer than 64 characters');
    }
    if (typeof p.invoice_type !== 'string' || !INVOICE_TYPES.includes(p.invoice_type)) {
      throw new Error(`unknown invoice_type ${String(p.invoice_type)}`);
    }
    if (typeof p.transaction_type !== 'string' || !TRANSACTION_TYPES.includes(p.transaction_type)) {
      throw new Error(`unknown transaction_type ${String(p.transaction_type)}`);
    }
    const total = p.total_amount_minor;
    if (typeof total !== 'number' || !Number.isInteger(total) || total < 0 || total > INT4_MAX) {
      throw new Error('total_amount_minor is not a non-negative integer of minor units');
    }
    // The REAL order id (an Advance shares it with the order's Normal Sale; the gateway's own
    // 'advance:<id>' key is kept apart in order_key).
    let orderId: string | null = null;
    if (p.order_id !== undefined && p.order_id !== null) {
      if (typeof p.order_id !== 'string' || !SYNC_UUID_RE.test(p.order_id)) {
        throw new Error('order_id is not a UUID');
      }
      orderId = p.order_id;
    }
    let employeeId: string | null = null;
    if (p.employee_id !== undefined && p.employee_id !== null) {
      if (typeof p.employee_id !== 'string' || !SYNC_UUID_RE.test(p.employee_id)) {
        throw new Error('employee_id is not a UUID');
      }
      employeeId = p.employee_id;
    }
    // Set by SyncService only after it verified the approval token; absent for a sale or a storno
    // that needed no approval.
    let approvedByEmployeeId: string | null = null;
    if (p.approved_by_employee_id !== undefined && p.approved_by_employee_id !== null) {
      if (
        typeof p.approved_by_employee_id !== 'string' ||
        !SYNC_UUID_RE.test(p.approved_by_employee_id)
      ) {
        throw new Error('approved_by_employee_id is not a UUID');
      }
      approvedByEmployeeId = p.approved_by_employee_id;
    }

    // A failed event has no completed_at (nothing was fiscalized), so its issued_at is the time
    // the gateway created the document, else the event's own occurredAt; a later success event
    // replaces it with completed_at.
    const issuedAt =
      parseDate(p.completed_at, 'completed_at') ??
      parseDate(p.created_at, 'created_at') ??
      parseDate(occurredAt, 'occurredAt');
    if (!issuedAt) throw new Error('document carries no completed_at, created_at or occurredAt');

    const base = {
      tenantId,
      locationId,
      gatewayDocumentId: id,
      orderId,
      orderKey: optString(p.order_key, 'order_key', 100),
      employeeId,
      approvedByEmployeeId,
      invoiceType: p.invoice_type,
      transactionType: p.transaction_type,
      totalAmountMinor: total,
      issuedAt,
    };

    if (!succeeded) {
      return {
        ...base,
        status: 'failed_terminal',
        lastError: optString(p.last_error, 'last_error', 10_000) ?? 'unknown failure',
        referentDocumentNumber: optString(
          p.referent_document_number,
          'referent_document_number',
          100
        ),
        // The failure carries no PFR facts; any request detail below is best-effort context.
        ...this.requestDetails(p.request_payload, p.payments),
      };
    }

    if (p.status !== undefined && p.status !== 'succeeded') {
      throw new Error(`fiscal.document.created for a document with status ${String(p.status)}`);
    }
    const invoiceNumber = optString(p.invoice_number, 'invoice_number', 100);
    if (!invoiceNumber) throw new Error('a succeeded document has no invoice_number');

    let taxItems: unknown = null;
    if (p.tax_items !== undefined && p.tax_items !== null) {
      try {
        taxItems = parseJson(p.tax_items);
      } catch {
        throw new Error('tax_items is not valid JSON');
      }
      if (!Array.isArray(taxItems)) throw new Error('tax_items is not a list');
    }

    return {
      ...base,
      status: 'succeeded',
      invoiceNumber,
      referentDocumentNumber: optString(
        p.referent_document_number,
        'referent_document_number',
        100
      ),
      sdcDateTime: parseDate(p.sdc_date_time, 'sdc_date_time'),
      verificationUrl: optString(p.verification_url, 'verification_url', 4000),
      taxItems,
      ...this.requestDetails(p.request_payload, p.payments),
    };
  }

  /**
   * Tender types and cashier. The tender is the gateway's explicit `payments` field when the
   * event has one (a malformed one is unknown, not patched up from elsewhere), else the list
   * inside its request payload (an older gateway); either way it must match the gateway's shape
   * or it is stored as unknown. Best-effort on purpose: the items and
   * buyer data in the request are never mirrored, and a request the gateway stored oddly must
   * not stop a fiscal number from being recorded.
   */
  private requestDetails(
    raw: unknown,
    explicitPayments: unknown
  ): { payments: unknown; cashier: string | null } {
    const hasExplicit = explicitPayments !== undefined;
    const explicit = normalizeTender(explicitPayments);
    try {
      const req = parseJson(raw) as { payments?: unknown; cashier?: unknown } | null;
      if (!req || typeof req !== 'object') return { payments: explicit, cashier: null };
      return {
        payments: hasExplicit ? explicit : normalizeTender(req.payments),
        cashier: typeof req.cashier === 'string' ? req.cashier.slice(0, 100) : null,
      };
    } catch {
      return { payments: explicit, cashier: null };
    }
  }
}
