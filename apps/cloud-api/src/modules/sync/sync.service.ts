import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { KdsBumpOutcome, KdsOfflineSyncService } from './kds-offline-sync.service';
import { and, eq, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { SyncEventDto } from './sync.dto';
import {
  ItemHasPaymentError,
  OrderItemNotFoundError,
  OrderNotOpenError,
  OrderService,
} from '../orders/order.service';
import {
  PaymentNotFoundError,
  PaymentOrderMismatchError,
  PaymentService,
} from '../payments/payment.service';
import { EmployeeAssertionService } from '../auth/employee-assertion.service';
import { parseEventTime } from './event-time';
import { FiscalMirrorService } from '../fiscal/fiscal-mirror.service';
import { LicenceStateService, type RequestLicence } from '../licence/licence-state.service';
import { licenceRefusal } from '../licence/licence-refusal';

/** The acting-employee fields every offline void event carries. */
interface OfflineVoidActor {
  employeeId?: string | null;
  /** The cloud-signed assertion the gateway verified at void time (raw header value). */
  employeeAssertion?: string;
  locationId?: string;
}

/**
 * The payload as stored in the inbox and audit trail: the employee assertion is a bearer
 * statement (valid for hours, usable on any till of the location), so it is not persisted.
 */
// employeeAssertion (cloud-api's own clients) and employee_assertion (the gateway's snake_case rows).
// approval_assertion: the supervisor approval of a storno, a bearer token of the same kind.
const BEARER_KEYS = ['employeeassertion', 'approvalassertion'];
const isBearerKey = (k: string) => BEARER_KEYS.includes(k.replace(/_/g, '').toLowerCase());
// shortcut: top level only; the assertion is never nested in any payload the gateway sends.
function withoutBearer(payload: SyncEventDto['payload']): SyncEventDto['payload'] {
  if (!payload || typeof payload !== 'object' || !Object.keys(payload).some(isBearerKey)) {
    return payload;
  }
  return Object.fromEntries(
    Object.entries(payload).filter(([k]) => !isBearerKey(k))
  ) as SyncEventDto['payload'];
}

/**
 * The payload as copied into an audit_logs row. A fiscal document event carries the printable
 * receipt image and the full request (items, buyer data); the inbox keeps those, but a refusal
 * audit must not duplicate them into a second, wider-read table.
 */
const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
const FISCAL_AUDIT_STRIPPED = ['invoice_image_base64', 'qr_code_base64', 'request_payload'];
function auditPayload(dto: SyncEventDto): SyncEventDto['payload'] {
  const payload = withoutBearer(dto.payload);
  if (!dto.eventType.startsWith('fiscal.document.')) return payload;
  return Object.fromEntries(
    Object.entries(payload).filter(([k]) => !FISCAL_AUDIT_STRIPPED.includes(k))
  );
}

// Lives in its own dependency-free module so a test can load it in a child process
// under a forced time zone; re-exported so existing importers keep working.
export { parseEventTime };

export interface SyncIngestResult {
  /**
   * `rejected`: the event can never be applied (malformed, or it names a payment
   * of another order). It is recorded in audit_logs and acknowledged with 2xx so
   * the gateway stops retrying — but the answer says what happened instead of
   * reporting an application that did not take place.
   */
  status: 'accepted' | 'duplicate' | 'rejected' | 'ignored';
  eventId: string;
  /** KDS offline events: why (`already_applied`, `superseded`, `order_not_found`, ...). */
  reason?: string;
  /** KDS offline events: the gateway should re-read the order's snapshot. */
  snapshotRequired?: boolean;
}

/** What applying an event did; `rejected` carries the reason recorded in the audit row. */
type ApplyOutcome = { rejected?: string; kds?: KdsBumpOutcome };

/** Shape of the payload sent for `order.created.offline` events (see Site Gateway's
 * LocalOrderService — apps/site-gateway/src/components/orders/local-order.service.ts). */
interface OrderCreatedOfflinePayload {
  clientOrderId: string;
  locationId: string;
  tableId?: string | null;
  areaId?: string | null;
  employeeId?: string | null;
  type?: string;
  guestCount?: number;
  currency?: string;
  note?: string | null;
  businessDate?: string;
  /** fiscal (default), training or non_fiscal: set while the till is in training mode. */
  receiptKind?: string | null;
  /** Gateway-stamped creation time (ISO, Z); used only to accept a late order made before a licence lock. */
  createdAt?: string;
}

/** Shape of the payload sent for `order.item_added.offline` events (see Site Gateway's
 * LocalOrderService.addItem). */
interface OrderItemAddedOfflinePayload {
  clientOrderId: string;
  clientItemId: string;
  productId?: string | null;
  productName: string;
  quantity: number;
  unitPriceMinor: number;
  kitchenStation?: string | null;
  employeeId?: string | null;
  /** Since v12 of the Site Gateway (POS modifiers): informational numbers — addItem re-prices
   * every modifier from the catalog (priceSource 'catalog'). */
  modifiers?: Array<{
    modifierId: string;
    name: string;
    priceDeltaMinor?: number;
    quantity?: number;
  }>;
  note?: string | null;
}

/** Shape of the payload sent for `order.sent_to_kitchen.offline` events (see Site Gateway's
 * LocalOrderService.sendToKitchen). `itemIds` is the exact set of local items that were
 * 'pending' at the moment the offline send-to-kitchen action happened — not "all pending",
 * because by the time this event applies on the cloud side more items may have been added
 * (and synced) since. */
interface OrderSentToKitchenOfflinePayload {
  clientOrderId: string;
  itemIds: string[];
  employeeId?: string | null;
}

/** Shape of the payload sent for `order.payment_recorded.offline` events (see Site Gateway's
 * LocalOrderService.recordPayment). `methodType` is 'cash' or 'card' (card = an external,
 * standalone terminal slip; `reference` carries its approval code) — both pass through as-is. */
interface OrderPaymentRecordedOfflinePayload {
  clientOrderId: string;
  clientPaymentId: string;
  locationId: string;
  methodType?: string;
  amountMinor: number;
  tipMinor?: number;
  currency?: string;
  reference?: string | null;
  employeeId?: string | null;
  cashSessionId?: string | null;
  /** Split by items: which lines of the bill this one tender pays (sum = amountMinor). Absent or
   * empty = the old whole-amount payment. Older clouds ignore the field. */
  allocations?: Array<{ orderItemId: string; amountMinor: number }> | null;
  /** What the closing receipt of the bill was: fiscal (default), training or non_fiscal. Older
   * gateways omit it, which means fiscal. */
  receiptKind?: string | null;
}

/** Payload of `fiscal.training_closed`: the location's first real fiscal receipt was issued. */
interface FiscalTrainingClosedPayload {
  closedAt: string;
  firstDocumentId?: string | null;
}

const RECEIPT_KINDS = ['fiscal', 'training', 'non_fiscal'] as const;

/** Shape of the payload sent for `order.payment_voided.offline` (Site Gateway's
 * LocalOrderService.voidPayment). */
interface OrderPaymentVoidedOfflinePayload extends OfflineVoidActor {
  clientOrderId: string;
  clientPaymentId: string;
  locationId?: string;
  employeeId?: string | null;
  reason?: string | null;
}

/** Shape of the payload sent for `order.item_voided.offline` (Site Gateway's
 * LocalOrderService.voidItem): an item removed from a still-open bill on the POS. */
interface OrderItemVoidedOfflinePayload extends OfflineVoidActor {
  clientOrderId: string;
  clientItemId: string;
  locationId?: string;
  employeeId?: string | null;
  reason?: string | null;
  /** Only when this void closed the bill: fiscal, training or non_fiscal. */
  receiptKind?: string | null;
  /** Whether the item was already sent to the kitchen when the gateway voided it. */
  wasSent?: boolean;
}

/**
 * Cloud-side inbox for the Site Gateway's transactional-outbox worker
 * (Phase 0 §22 inbox/dedup, §24 Gateway -> Cloud sync).
 *
 * Idempotency shape mirrors IdempotencyService (apps/cloud-api/src/common/idempotency)
 * but is adapted for event sync rather than HTTP request/response caching: there is no
 * response body to replay, just an at-least-once event stream that must collapse to
 * exactly-once application. The unique (tenant_id, event_id) constraint on
 * sync_inbox_events is the actual dedup boundary — `onConflictDoNothing` makes a
 * redelivery a true no-op at the database level, race-safe under concurrent retries.
 */
@Injectable()
export class SyncService {
  private readonly logger = new Logger(SyncService.name);

  constructor(
    @Inject('DRIZZLE_DB') private db: any,
    private readonly orderService: OrderService,
    private readonly paymentService: PaymentService,
    private readonly assertions: EmployeeAssertionService,
    private readonly fiscalMirror: FiscalMirrorService,
    // Optional so the existing specs that build SyncService by hand keep compiling; a missing one
    // answers 503 (retried), never a silent accept.
    @Optional() private readonly kdsOffline?: KdsOfflineSyncService,
    // Optional for the same reason; /sync/* is @SkipAuth, so LicenceGuard never sees a new order.
    @Optional() private readonly licence?: LicenceStateService
  ) {}

  /**
   * @param authenticatedTenantId tenant of the AUTHENTICATED device that delivered this
   *   event (set by SyncDeviceAuthGuard from the `devices` row the `X-Device-ID` /
   *   `X-Device-Credential` pair resolved to). This is the only source of tenancy for
   *   an ingested event — it is never taken from the request body or the `x-tenant-id`
   *   header, both of which are caller-controlled and used to be all that stood between
   *   an anonymous POST and a real order + cash payment in another business's books.
   * @param authenticatedDeviceId id of that same authenticated device
   *   (SyncDeviceAuthGuard's `request.deviceId`). It is the actor on every audit row
   *   this event writes. The body's `gatewayId` is the gateway's own claim — it is
   *   neither checked nor trusted, so it is kept only as metadata.
   */
  async ingestEvent(
    authenticatedTenantId: string | undefined,
    authenticatedDeviceId: string | undefined,
    dto: SyncEventDto,
    /** The authenticated device's location (SyncDeviceAuthGuard), when it is bound to one. */
    authenticatedLocationId?: string
  ): Promise<SyncIngestResult> {
    if (!authenticatedTenantId) {
      // Defence in depth: the controller only reaches here past SyncDeviceAuthGuard,
      // which cannot succeed without a tenant-bearing device row. Fail closed anyway
      // rather than fall back to a body/header-supplied tenant.
      throw new BadRequestException('SYNC_EVENT_MISSING_TENANT_ID');
    }
    if (!authenticatedDeviceId) {
      // Same guard, same reasoning: never fall back to the body's gatewayId for the actor.
      throw new BadRequestException('SYNC_EVENT_MISSING_DEVICE_ID');
    }

    // A body tenantId that disagrees with the authenticated device is a hard rejection,
    // NOT a silent override: a gateway legitimately paired to tenant A has no reason to
    // ever emit an event labelled tenant B, so the disagreement is an attack signal
    // (forged/replayed envelope) and must not be quietly normalised away. Thrown before
    // applyEvent, so no business effect is applied.
    if (dto.tenantId && dto.tenantId !== authenticatedTenantId) {
      this.logger.warn(
        `Rejected sync event ${dto.eventId}: body tenantId does not match the authenticated device's tenant`
      );
      throw new ForbiddenException('SYNC_EVENT_TENANT_MISMATCH');
    }

    const effectiveTenantId = authenticatedTenantId;

    // Business-effect application runs before the inbox dedup insert, and unconditionally on
    // every delivery (including replays) — for event types handled here, the effect itself is
    // idempotent on a durable id carried in the event (e.g. order.created.offline is keyed on
    // the Gateway-issued client order UUID, see OrderService.create), so re-applying it on a
    // retry is always safe. This also means a transient failure here (e.g. a DB blip) surfaces
    // as a 5xx and the Gateway's outbox worker retries with backoff — the inbox row below is
    // only recorded once the effect has actually landed, so a retry always re-attempts a
    // failed effect instead of getting silently swallowed by dedup.
    // A kitchen bump is NOT safe to re-apply: after a recall, a replay of the old `ready` would
    // move the item forward again. So for this type the inbox is consulted first and a known
    // eventId is a duplicate without touching the item (the other types re-apply idempotently).
    if (dto.eventType === 'kds.item.bumped.offline') {
      const [seen] = await this.db
        .select({ id: schema.syncInboxEvents.id })
        .from(schema.syncInboxEvents)
        .where(
          and(
            eq(schema.syncInboxEvents.tenantId, effectiveTenantId),
            eq(schema.syncInboxEvents.eventId, dto.eventId)
          )
        )
        .limit(1);
      if (seen) return { status: 'duplicate', eventId: dto.eventId };
    }

    const outcome = await this.applyEvent(
      effectiveTenantId,
      authenticatedDeviceId,
      dto,
      authenticatedLocationId
    );

    // The order (or the line) is not on the cloud yet, or never will be: the answer is final for
    // the gateway, but the event is NOT recorded, so a resend of the same eventId after the order
    // has arrived is evaluated again instead of being swallowed as a duplicate (a lost bump).
    // no_kitchen_ticket is the same: a manual requeue of the event must be evaluated again, not
    // answered as a duplicate.
    if (
      outcome.kds?.status === 'rejected' &&
      (outcome.kds.reason === 'order_not_found' || outcome.kds.reason === 'no_kitchen_ticket')
    ) {
      this.logger.warn(
        `Rejected sync event ${dto.eventId} (${dto.eventType}): ${outcome.kds.reason}`
      );
      return {
        status: 'rejected',
        eventId: dto.eventId,
        reason: outcome.kds.reason,
        ...(outcome.kds.snapshotRequired ? { snapshotRequired: true } : {}),
      };
    }

    if (outcome.kds && outcome.kds.status !== 'accepted') {
      return this.recordRejectedEvent(
        effectiveTenantId,
        authenticatedDeviceId,
        dto,
        outcome.kds.reason,
        {
          status: outcome.kds.status,
          action: outcome.kds.status === 'ignored' ? 'kds.offline_event_ignored' : undefined,
          snapshotRequired: outcome.kds.snapshotRequired,
        }
      );
    }

    if (outcome.rejected) {
      return this.recordRejectedEvent(
        effectiveTenantId,
        authenticatedDeviceId,
        dto,
        outcome.rejected
      );
    }

    // The inbox row and the clock_skew audit row land together: a crash between them would leave
    // an applied event with no trace of the adjustment.
    const inserted = await this.db.transaction(async (tx: any) => {
      const fresh = await this.insertInboxRow(tx, effectiveTenantId, dto);
      // Only on the first delivery (the inbox row was just inserted), so a replay writes no second.
      if (fresh && outcome.kds?.reason === 'clock_skew') {
        await tx.insert(schema.auditLogs).values({
          tenantId: effectiveTenantId,
          actorType: 'device',
          actorId: authenticatedDeviceId,
          action: 'kds.offline_event_adjusted',
          resourceType: 'sync_event',
          resourceId: dto.eventId,
          metadata: {
            eventType: dto.eventType,
            aggregateId: dto.aggregateId,
            reason: 'clock_skew',
            claimedOccurredAt: dto.occurredAt ?? null,
            claimedGatewayId: dto.gatewayId ?? null,
          },
        });
      }
      return fresh;
    });

    if (!inserted) {
      // Row already existed for (tenantId, eventId) — this is a replayed delivery
      // (e.g. the Gateway retried after a timeout even though the cloud had already
      // committed it). Acknowledge as duplicate so the Gateway can safely mark its
      // outbox row delivered without double-applying anything.
      return { status: 'duplicate', eventId: dto.eventId };
    }

    return {
      status: 'accepted',
      eventId: dto.eventId,
      ...(outcome.kds?.reason ? { reason: outcome.kds.reason } : {}),
      ...(outcome.kds?.snapshotRequired ? { snapshotRequired: true } : {}),
    };
  }

  /**
   * Dispatches known event types to their real business effect. Event types with no handler
   * here are recorded in the inbox for audit purposes only (the behavior of every event type
   * before this dispatch existed).
   */
  private async applyEvent(
    tenantId: string,
    deviceId: string,
    dto: SyncEventDto,
    deviceLocationId?: string
  ): Promise<ApplyOutcome> {
    await this.assertEventInDeviceLocation(tenantId, deviceId, dto, deviceLocationId);
    switch (dto.eventType) {
      case 'order.created.offline':
        await this.applyOrderCreatedOffline(tenantId, deviceId, dto, deviceLocationId);
        break;
      case 'order.item_added.offline':
        await this.applyOrderItemAddedOffline(tenantId, dto);
        break;
      case 'order.sent_to_kitchen.offline':
        await this.applyOrderSentToKitchenOffline(tenantId, dto);
        break;
      case 'order.payment_recorded.offline':
        await this.applyOrderPaymentRecordedOffline(tenantId, deviceId, dto);
        break;
      case 'order.payment_voided.offline':
        return this.applyOrderPaymentVoidedOffline(tenantId, deviceId, dto);
      case 'order.item_voided.offline':
        return this.applyOrderItemVoidedOffline(tenantId, deviceId, dto);
      case 'fiscal.training_closed':
        return this.applyFiscalTrainingClosed(tenantId, deviceId, dto, deviceLocationId);
      case 'fiscal.document.created':
      case 'fiscal.document.failed':
        return this.applyFiscalDocument(tenantId, deviceId, dto, deviceLocationId);
      case 'kds.item.bumped.offline':
        return this.applyKdsBump(tenantId, deviceId, dto, deviceLocationId);
      default:
        // Never ack what nothing applied: an unknown type answered `accepted` made the gateway
        // mark it delivered and the effect was silently lost (e.g. kds.* before its handler, or
        // order.status_changed.offline, which this phase does not have). `rejected` leaves the
        // outbox and lands in the gateway's rejected log plus an audit row, so it is seen.
        return { rejected: 'unsupported_event_type' };
    }
    return {};
  }

  /**
   * Offline kitchen bump (docs/superpowers/specs/2026-12-22-kds-offline-sync-cloud-contract.md).
   * A device bound to no location is refused like every other effect event; a foreign tenant or
   * location is `rejected order_not_found`, decided by KdsOfflineSyncService.
   */
  private async applyKdsBump(
    tenantId: string,
    deviceId: string,
    dto: SyncEventDto,
    deviceLocationId?: string
  ): Promise<ApplyOutcome> {
    if (!deviceLocationId) {
      return this.refuseEvent(
        tenantId,
        deviceId,
        dto,
        'SYNC_DEVICE_LOCATION_REQUIRED',
        'the authenticated device is not bound to a location'
      );
    }
    if (!this.kdsOffline) {
      throw new ServiceUnavailableException('KDS offline sync is not wired');
    }
    return { kds: await this.kdsOffline.applyBump(tenantId, deviceLocationId, dto.payload) };
  }

  /**
   * A device bound to a location may only touch that location's bills (same rule as
   * order.created.offline). The tenant filter alone let a till of location X add items to,
   * send to the kitchen, charge or void on an order of sibling location Y by naming its id.
   * Checked: the payload's own locationId, the order's stored location, and the cash session's.
   * An order not on the cloud yet is left to the handlers (a 404 the outbox retries). Refusal
   * is the audited 422 of refuseEvent, never applied, never acked.
   * A device bound to no location may only create orders: every other effect event is refused.
   */
  private async assertEventInDeviceLocation(
    tenantId: string,
    deviceId: string,
    dto: SyncEventDto,
    deviceLocationId?: string
  ): Promise<void> {
    const isOrder = dto.eventType.startsWith('order.');
    // Only event types with a business effect need a scope; inbox-only types change nothing.
    if (!isOrder && !dto.eventType.startsWith('fiscal.document.')) return;
    if (dto.eventType === 'order.created.offline') return; // checked in its own handler
    if (!deviceLocationId) {
      // Nothing to scope to: refuse rather than let an unbound device touch any location.
      return this.refuseEvent(
        tenantId,
        deviceId,
        dto,
        'SYNC_DEVICE_LOCATION_REQUIRED',
        'the authenticated device is not bound to a location'
      );
    }
    if (!isOrder) return; // fiscal documents are scoped by FiscalMirrorService
    const mismatch = (what: string) =>
      this.refuseEvent(
        tenantId,
        deviceId,
        dto,
        'SYNC_EVENT_LOCATION_MISMATCH',
        `${what} differs from the authenticated device location`
      );
    const payload = dto.payload as unknown as {
      clientOrderId?: string;
      locationId?: string;
      cashSessionId?: string | null;
    };
    if (payload.locationId && payload.locationId !== deviceLocationId) {
      return mismatch('event location');
    }
    const orderId = payload.clientOrderId ?? dto.aggregateId;
    if (orderId && UUID_RE.test(orderId)) {
      const [order] = await this.db
        .select({ locationId: schema.orders.locationId })
        .from(schema.orders)
        .where(and(eq(schema.orders.id, orderId), eq(schema.orders.tenantId, tenantId)))
        .limit(1);
      if (order && order.locationId !== deviceLocationId) return mismatch('order location');
    }
    if (payload.cashSessionId && UUID_RE.test(payload.cashSessionId)) {
      const [session] = await this.db
        .select({ locationId: schema.cashSessions.locationId })
        .from(schema.cashSessions)
        .where(
          and(
            eq(schema.cashSessions.id, payload.cashSessionId),
            eq(schema.cashSessions.tenantId, tenantId)
          )
        )
        .limit(1);
      if (session && session.locationId !== deviceLocationId) {
        return mismatch('cash session location');
      }
    }
  }

  /**
   * Mirrors a gateway fiscal document into fiscal_documents (see FiscalMirrorService). The
   * mirror decides; this maps its verdict onto the transport: a foreign tenant is the same 403
   * as a body tenant mismatch, a foreign location the same audited 422 as an offline order, and
   * a document the table could not hold is a recorded rejection (200, never retried).
   */
  private async applyFiscalDocument(
    tenantId: string,
    deviceId: string,
    dto: SyncEventDto,
    deviceLocationId?: string
  ): Promise<ApplyOutcome> {
    const outcome = await this.fiscalMirror.apply(
      tenantId,
      dto.eventType,
      this.withVerifiedApproval(tenantId, dto.payload),
      deviceLocationId,
      dto.occurredAt
    );
    if (outcome.result === 'rejected') return { rejected: outcome.reason };
    if (outcome.result === 'refused') {
      if (outcome.code === 'SYNC_EVENT_TENANT_MISMATCH') {
        this.logger.warn(
          `Rejected sync event ${dto.eventId}: fiscal document tenant does not match the authenticated device's tenant`
        );
        throw new ForbiddenException(outcome.code);
      }
      await this.refuseEvent(tenantId, deviceId, dto, outcome.code, outcome.reason);
    }
    return {};
  }

  /**
   * Marks the order with the kind of receipt the gateway says it was closed with.
   *  - No kind: nothing is known, nothing changes (partial payments, older gateways).
   *  - Unknown kind: ignored with a warning, so a newer gateway never stalls an outbox that carries
   *    money; the bill stays as it was.
   *  - fiscal: the bill was fiscalized, so it counts, even if it was opened in training mode.
   *  - training / non_fiscal: refused when the cloud already holds a real fiscal document for this
   *    bill, and training also when it was rung up after the location's training mode closed for good. A refusal
   *    never drops the payment: it is recorded, the bill counts as fiscal and an audit row says why.
   */
  private async markReceiptKind(
    tenantId: string,
    deviceId: string,
    dto: SyncEventDto,
    orderId: string,
    kind: string | null | undefined
  ): Promise<void> {
    if (!kind) return;
    if (!(RECEIPT_KINDS as readonly string[]).includes(kind)) {
      this.logger.warn(`Ignoring unknown receiptKind ${kind} on order ${orderId}`);
      return;
    }
    const mine = and(eq(schema.orders.id, orderId), eq(schema.orders.tenantId, tenantId));
    const setKind = (value: string) =>
      this.db
        .update(schema.orders)
        .set({ receiptKind: value })
        .where(and(mine, sql`${schema.orders.receiptKind} <> ${value}`));
    if (kind === 'fiscal') {
      await setKind('fiscal');
      return;
    }
    const [order] = await this.db
      .select({ locationId: schema.orders.locationId })
      .from(schema.orders)
      .where(mine)
      .limit(1);
    if (!order) return;
    const conflict = await this.receiptKindConflict(
      tenantId,
      orderId,
      order.locationId,
      kind,
      dto.occurredAt
    );
    if (!conflict) {
      await setKind(kind);
      return;
    }
    await setKind('fiscal');
    this.logger.warn(`Refused receiptKind ${kind} on order ${orderId}: ${conflict}`);
    await this.db.insert(schema.auditLogs).values({
      tenantId,
      actorType: 'device',
      actorId: deviceId,
      action: 'sync.receipt_kind_refused',
      resourceType: 'order',
      resourceId: orderId,
      metadata: { eventId: dto.eventId, eventType: dto.eventType, kind, reason: conflict },
    });
  }

  private async receiptKindConflict(
    tenantId: string,
    orderId: string,
    locationId: string,
    kind: string,
    occurredAt: string | undefined
  ): Promise<string | null> {
    const [doc] = await this.db
      .select({ id: schema.fiscalDocuments.id })
      .from(schema.fiscalDocuments)
      .where(
        and(
          eq(schema.fiscalDocuments.tenantId, tenantId),
          eq(schema.fiscalDocuments.orderId, orderId),
          eq(schema.fiscalDocuments.status, 'succeeded'),
          sql`${schema.fiscalDocuments.invoiceType} <> 'Training'`
        )
      )
      .limit(1);
    if (doc) return 'order_already_fiscalized';
    if (kind !== 'training') return null;
    const [closed] = await this.db
      .select({ at: schema.fiscalLocationSettings.fiscalTrainingClosedAt })
      .from(schema.fiscalLocationSettings)
      .where(
        and(
          eq(schema.fiscalLocationSettings.tenantId, tenantId),
          eq(schema.fiscalLocationSettings.locationId, locationId)
        )
      )
      .limit(1);
    if (!closed?.at) return null;
    // A training bill rung up BEFORE the first real receipt may reach the cloud after it (offline
    // outbox); that one is legitimate. Anything stamped at or after the closing, or without a
    // usable time, is refused.
    const at = occurredAt ? new Date(occurredAt).getTime() : NaN;
    return at < closed.at.getTime() ? null : 'training_closed_for_location';
  }

  /**
   * The location's first real fiscal receipt (the gateway closes its training mode with it). Written
   * once and never changed: a redelivery or a second event leaves the stored value alone, and the
   * location is the device's own, never a body field. The gateway checks this value before it lets
   * training mode be switched on again, so it must outlive the gateway's local copy.
   */
  private async applyFiscalTrainingClosed(
    tenantId: string,
    deviceId: string,
    dto: SyncEventDto,
    deviceLocationId?: string
  ): Promise<ApplyOutcome> {
    const payload = dto.payload as unknown as FiscalTrainingClosedPayload;
    const closedAt = new Date(payload?.closedAt);
    if (!deviceLocationId || Number.isNaN(closedAt.getTime())) {
      return { rejected: 'invalid_training_closed' };
    }
    const t = schema.fiscalLocationSettings;
    await this.db
      .insert(t)
      .values({
        tenantId,
        locationId: deviceLocationId,
        fiscalTrainingClosedAt: closedAt,
        fiscalTrainingFirstDocumentId: payload.firstDocumentId ?? null,
      })
      .onConflictDoUpdate({
        target: [t.tenantId, t.locationId],
        set: {
          fiscalTrainingClosedAt: closedAt,
          fiscalTrainingFirstDocumentId: payload.firstDocumentId ?? null,
        },
        setWhere: sql`${t.fiscalTrainingClosedAt} IS NULL`,
      });
    return {};
  }

  /**
   * A storno event names its approver (`approved_by_employee_id`) next to the raw approval token.
   * The approver is mirrored only when the token verifies for exactly that approver and the
   * document's employee as requester; anything else mirrors the document WITHOUT an approver,
   * because the fiscal fact is the gateway's and must not be lost over an audit field. The raw
   * token never goes on to the mirror.
   */
  private withVerifiedApproval(
    tenantId: string,
    payload: SyncEventDto['payload']
  ): SyncEventDto['payload'] {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
    const {
      approval_assertion: token,
      approved_by_employee_id: approver,
      ...rest
    } = payload as Record<string, unknown>;
    if (approver === undefined || approver === null) return rest;
    let verdict: { ok: true } | { ok: false; reason: string } = {
      ok: false,
      reason: 'MISSING_FIELDS',
    };
    if (
      typeof approver === 'string' &&
      typeof token === 'string' &&
      typeof rest.employee_id === 'string'
    ) {
      try {
        verdict = this.assertions.verifyApproval(token, {
          tenantId,
          approverId: approver,
          requesterId: rest.employee_id,
        });
      } catch {
        // No signing key configured (503): the audit field is lost, the fiscal fact is not.
        verdict = { ok: false, reason: 'VERIFIER_UNAVAILABLE' };
      }
    }
    if (!verdict.ok) {
      this.logger.warn(
        `Fiscal event mirrored without its approver: approval not verified (${verdict.reason})`
      );
      return { ...rest, approved_by_employee_id: null };
    }
    return { ...rest, approved_by_employee_id: approver };
  }

  /**
   * Owner ruling: an order taken while the licence was valid is accepted when it arrives late.
   * The gateway stamps payload.createdAt (ISO with Z, its trusted clock: when the order was made).
   * It counts only when it is a real, past time and createdAt + 1 s lies before a time the cloud
   * holds itself (lockedSince: first seen locked, or the end of grace). occurredAt is the till
   * computer's clock and is not used here. No createdAt, no known lock time, a future or senseless
   * createdAt: refuse (the gateway keeps the event queued). A gateway that lies about createdAt
   * can still claim a time inside a lock window it was not offline for.
   */
  private madeBeforeTheLock(createdAt: unknown, licence: RequestLicence): boolean {
    // EXPIRED, or the parent's own 'none' (a cancelled subscription) after a licence that was valid.
    const locked = licence.state === 'EXPIRED' || (licence.state === 'NONE' && licence.parentNone);
    if (!locked || !licence.lockedSince) return false;
    if (
      typeof createdAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(createdAt)
    ) {
      return false;
    }
    const at = Date.parse(createdAt);
    if (Number.isNaN(at) || at < Date.UTC(2020, 0, 1) || at > Date.now()) return false;
    return at + 1000 < licence.lockedSince.getTime();
  }

  /**
   * Creates the real `orders` row for an order that was created locally on the Site Gateway
   * while WAN was unavailable (Phase 2 offline slice — see
   * docs/superpowers/specs/2026-08-18-offline-order-creation.md). Delegates entirely to
   * OrderService.create so this stays the single source of truth for order-creation business
   * logic (reference integrity, order_number generation, status history) — idempotent on
   * `clientOrderId`, which becomes the real order's id.
   */
  private async applyOrderCreatedOffline(
    tenantId: string,
    deviceId: string,
    dto: SyncEventDto,
    deviceLocationId?: string
  ): Promise<void> {
    const payload = dto.payload as unknown as OrderCreatedOfflinePayload;
    const clientOrderId = payload.clientOrderId ?? dto.aggregateId;

    // Owner ruling: what exists is finished, new work is locked. A NEW bill is refused with 402
    // under an expiry or a block (the gateway keeps it queued and resends it once the licence is
    // back); a replay of a bill the cloud already holds is not new and passes.
    if (this.licence) {
      const licence = await this.licence.getForTenant(tenantId);
      if (licence.state === 'EXPIRED' || licence.state === 'NONE') {
        const [known] = await this.db
          .select({ id: schema.orders.id })
          .from(schema.orders)
          .where(and(eq(schema.orders.id, clientOrderId), eq(schema.orders.tenantId, tenantId)))
          .limit(1);
        if (!known) {
          if (!this.madeBeforeTheLock((dto.payload as any)?.createdAt, licence))
            throw licenceRefusal(licence);
          // The gateway supplies createdAt, so every order let in under a lock leaves a trace: who
          // sent it, what it claimed and the lock time it was measured against.
          await this.db.insert(schema.auditLogs).values({
            tenantId,
            actorType: 'device',
            actorId: deviceId,
            action: 'sync.order_accepted_late',
            resourceType: 'order',
            resourceId: clientOrderId,
            metadata: {
              eventId: dto.eventId,
              createdAt: (dto.payload as any)?.createdAt,
              lockedSince: licence.lockedSince?.toISOString() ?? null,
              licenceState: licence.state,
              reason: licence.reason ?? null,
            },
          });
        }
      }
    }

    // A device bound to a location creates orders at THAT location only (review R1). Without
    // this, one device of the tenant could open a staff-managed bill at a sibling location's
    // table and lock its QR guests and its own gateway out of it.
    if (deviceLocationId && payload.locationId !== deviceLocationId) {
      await this.refuseEvent(
        tenantId,
        deviceId,
        dto,
        'SYNC_EVENT_LOCATION_MISMATCH',
        'order location differs from the authenticated device location'
      );
    }

    try {
      await this.orderService.create({
        // A table bill a till opened is staff-managed from the start (review N2b): the gateway
        // that delivered it holds and charges it, so the QR guest must not open bills beside it
        // there (OrderService refuses them with the "pozovite konobara" message). Only for a
        // device bound to this very location (checked above): an unbound device marks nothing.
        ...(payload.tableId && deviceLocationId ? { adoptedByDeviceId: deviceId } : {}),
        id: clientOrderId,
        tenantId,
        locationId: payload.locationId,
        tableId: payload.tableId ?? undefined,
        areaId: payload.areaId ?? undefined,
        employeeId: payload.employeeId ?? undefined,
        type: payload.type,
        guestCount: payload.guestCount,
        currency: payload.currency,
        note: payload.note ?? undefined,
        businessDate: payload.businessDate,
      });
      // A bill opened in training mode is marked from the start, so an unpaid one never counts either.
      await this.markReceiptKind(tenantId, deviceId, dto, clientOrderId, payload.receiptKind);
    } catch (error) {
      this.logger.error(
        `Failed to apply order.created.offline for clientOrderId=${clientOrderId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      throw error;
    }
  }

  /**
   * Adds a line item to an order that was created locally on the Site Gateway (Phase 2 offline
   * slice 2 — see docs/superpowers/specs/2026-08-18-offline-order-creation.md). Delegates
   * entirely to OrderService.addItem, which is itself idempotent on `clientItemId` (see
   * AddOrderItemInput.id's doc comment) — a redelivery of this event is a clean no-op.
   *
   * Ordering safety: this event's payload references an order by `clientOrderId`, which must
   * already exist as a real `orders` row (created by an earlier `order.created.offline` event)
   * for OrderService.addItem to succeed — it calls `ensureOrder` internally and throws
   * NotFoundException if the order isn't there yet. That exception is deliberately NOT caught
   * here: it propagates up through `ingestEvent` as a thrown error, so (a) the inbox dedup row
   * is never recorded for this delivery, and (b) the Gateway's outbox worker sees a 404, which
   * it retries indefinitely with backoff (OutboxWorker.classifyDeliveryFailure: 404 means "an
   * earlier event has not landed yet", never a verdict). The event is never silently dropped.
   *
   * How this event can still arrive before its order: the Gateway's OutboxWorker sends each
   * order's events strictly in insertion order (an event is held while an earlier undelivered
   * event of the same aggregate exists), so a live gateway no longer races them. The guard is
   * still what keeps the cloud correct when the order's own order.created.offline was
   * dead-lettered or skipped by an operator: its followers are released, this NotFound makes
   * them wait (and show as stuck on the gateway) until the order is requeued and lands, rather
   * than being lost or applied against a nonexistent order.
   */
  /**
   * The till sold at its own price; the cloud re-derived the catalog price (owner decision: the new
   * price stands). When they differ the gap is kept as an open item for a manager to write off, and
   * nothing else changes. Idempotent on the item (a redelivery inserts nothing).
   */
  private async recordPriceDifference(
    tenantId: string,
    orderId: string,
    itemId: string,
    payload: OrderItemAddedOfflinePayload
  ): Promise<void> {
    if (!Number.isInteger(payload.unitPriceMinor)) return;
    const [item] = await this.db
      .select({
        id: schema.orderItems.id,
        productName: schema.orderItems.productName,
        quantity: schema.orderItems.quantity,
        unitPriceMinor: schema.orderItems.unitPriceMinor,
      })
      .from(schema.orderItems)
      .where(and(eq(schema.orderItems.id, itemId), eq(schema.orderItems.orderId, orderId)))
      .limit(1);
    if (!item) return;
    // Compare the whole price of one unit: the item price plus its modifiers, both sides.
    const cloudMods = await this.db
      .select()
      .from(schema.orderItemModifiers)
      .where(eq(schema.orderItemModifiers.orderItemId, itemId));
    const cloudModTotal = cloudMods.reduce(
      (s: number, m: any) => s + m.priceDeltaMinor * m.quantity,
      0
    );
    // Only modifiers the cloud holds count; the till's number replaces the cloud's for that one.
    const tillModTotal = (payload.modifiers ?? []).reduce((sum, m) => {
      const cloud = cloudMods.find((c: any) => c.modifierId === m.modifierId);
      if (!cloud) return sum;
      const delta = Number.isInteger(m.priceDeltaMinor)
        ? m.priceDeltaMinor!
        : cloud.priceDeltaMinor;
      return sum + delta * (m.quantity ?? 1);
    }, 0);
    const tillUnit = payload.unitPriceMinor + tillModTotal;
    const cloudUnit = item.unitPriceMinor + cloudModTotal;
    if (tillUnit === cloudUnit) return;
    await this.db
      .insert(schema.orderPriceDifferences)
      .values({
        tenantId,
        orderId,
        orderItemId: item.id,
        productName: item.productName,
        quantity: item.quantity,
        tillUnitPriceMinor: tillUnit,
        catalogUnitPriceMinor: cloudUnit,
        differenceMinor: (cloudUnit - tillUnit) * item.quantity,
      })
      .onConflictDoNothing();
  }

  private async applyOrderItemAddedOffline(tenantId: string, dto: SyncEventDto): Promise<void> {
    const payload = dto.payload as unknown as OrderItemAddedOfflinePayload;
    const clientOrderId = payload.clientOrderId;
    const clientItemId = payload.clientItemId ?? dto.aggregateId;

    try {
      await this.orderService.addItem(
        clientOrderId,
        {
          id: clientItemId,
          productId: payload.productId ?? undefined,
          productName: payload.productName,
          quantity: payload.quantity,
          unitPriceMinor: payload.unitPriceMinor,
          kitchenStation: payload.kitchenStation ?? undefined,
          modifiers: payload.modifiers?.map((m) => ({
            modifierId: m.modifierId,
            name: m.name,
            quantity: m.quantity ?? 1,
          })),
          note: payload.note ?? undefined,
        },
        {
          tenantId,
          employeeId: payload.employeeId ?? undefined,
          // No expectedRevision: there is no meaningful cloud-side revision to optimistically
          // lock against when applying an offline-queued event — see the class doc.
          expectedRevision: undefined,
          // The price in the payload came from the till via the gateway; it is re-derived from
          // the catalog exactly as a cloud-direct add-item would be (see priceFromCatalog for
          // the queued-while-the-price-changed caveat).
          priceSource: 'catalog',
          // The gateway's offline add-item has no discount field at all; an event claiming one
          // is refused rather than trusted (there is no authenticated employee to check here).
          discountAllowed: false,
        }
      );
      await this.recordPriceDifference(tenantId, clientOrderId, clientItemId, payload);
    } catch (error) {
      this.logger.error(
        `Failed to apply order.item_added.offline for clientOrderId=${clientOrderId} clientItemId=${clientItemId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      throw error;
    }
  }

  /**
   * Sends the (offline-time-)pending items of a locally-created order to the kitchen (Phase 2
   * offline slice 2). Delegates entirely to OrderService.sendItemsToKitchen, which throws
   * NotFoundException the same way addItem does if `clientOrderId` doesn't exist yet — same
   * ordering-safety reasoning as applyOrderItemAddedOffline's doc comment applies here
   * verbatim, and is not repeated.
   *
   * Idempotency on redelivery: OrderService.sendItemsToKitchen now only creates production
   * tickets for items whose status was still 'pending' at the moment it runs (see the
   * `newlySentIds` guard added to that method) — a repeat delivery of the same `itemIds` (all
   * already 'sent' from the first successful application) creates zero new tickets, so this
   * event is safe to re-apply exactly like the other two offline event types.
   */
  private async applyOrderSentToKitchenOffline(tenantId: string, dto: SyncEventDto): Promise<void> {
    const payload = dto.payload as unknown as OrderSentToKitchenOfflinePayload;
    const clientOrderId = payload.clientOrderId ?? dto.aggregateId;

    try {
      await this.orderService.sendItemsToKitchen(clientOrderId, payload.itemIds, {
        tenantId,
        employeeId: payload.employeeId ?? undefined,
        expectedRevision: undefined,
      });
    } catch (error) {
      this.logger.error(
        `Failed to apply order.sent_to_kitchen.offline for clientOrderId=${clientOrderId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      throw error;
    }
  }

  /**
   * Records a cash payment that was captured locally on the Site Gateway while WAN was
   * unavailable (Phase 2 offline slice 3 — see docs/superpowers/specs/2026-08-18-offline-order-
   * creation.md "Offline payment capture"). Delegates entirely to PaymentService.capturePayment,
   * which is itself idempotent on `clientPaymentId` (mirrors OrderService.create's own `id`
   * pattern) — a redelivery of this event is a clean no-op instead of double-capturing the
   * payment or double-crediting the order's `paidMinor`.
   *
   * `methodType` is 'cash' or 'card' (card = a standalone terminal slip, `reference` carries its
   * approval code); both are passed through as received. The gateway enforced the remaining
   * balance locally, so the cloud records the payment with `enforceRemaining: false` rather
   * than refuse money that was already taken.
   *
   * Ordering safety: same reasoning as applyOrderItemAddedOffline's doc comment (not repeated
   * in full here) — `orderId` must already exist as a real `orders` row (from an earlier
   * `order.created.offline` event) for `ensureOrder` inside `capturePayment` to succeed. A
   * NotFoundException is deliberately not caught here, so the event is retried by the Gateway's
   * outbox worker until the order it depends on has landed, instead of being lost or silently
   * dropped.
   */
  private async applyOrderPaymentRecordedOffline(
    tenantId: string,
    deviceId: string,
    dto: SyncEventDto
  ): Promise<void> {
    const payload = dto.payload as unknown as OrderPaymentRecordedOfflinePayload;
    const clientOrderId = payload.clientOrderId ?? dto.aggregateId;
    const clientPaymentId = payload.clientPaymentId;

    // Split by items. The shape (UUIDs, integer amounts >= 1) was checked at the DTO boundary
    // (400). What only the service can judge: the lines must add up to the tender. A mismatch is
    // a client bug that no retry fixes, so it is audited and refused 422 (dead-lettered where an
    // operator sees it: the money was taken and has to be reconciled by a person), never
    // silently recorded with an attribution that contradicts the amount.
    const allocations = payload.allocations?.length
      ? payload.allocations.map((a) => ({ orderItemId: a.orderItemId, amountMinor: a.amountMinor }))
      : undefined;
    if (allocations) {
      const sum = allocations.reduce((s, a) => s + a.amountMinor, 0);
      if (sum !== payload.amountMinor) {
        await this.refuseEvent(
          tenantId,
          deviceId,
          dto,
          'SYNC_PAYMENT_REFUSED',
          'allocations_sum_mismatch',
          `allocations ${sum} != amountMinor ${payload.amountMinor}`
        );
      }
    }

    try {
      await this.paymentService.capturePayment({
        id: clientPaymentId,
        // Always the resolved effectiveTenantId this event's inbox dedup row is recorded
        // under (see ingestEvent) — never payload.tenantId, which is caller-controlled and
        // would let a forged/misrouted event capture a real payment under a different
        // tenant than the one the sync pipeline's own audit trail says it came from.
        tenantId,
        locationId: payload.locationId,
        orderId: clientOrderId,
        methodType: payload.methodType ?? 'cash',
        amountMinor: payload.amountMinor,
        tipMinor: payload.tipMinor,
        currency: payload.currency,
        reference: payload.reference ?? undefined,
        employeeId: payload.employeeId ?? undefined,
        cashSessionId: payload.cashSessionId ?? undefined,
        allocations,
        // The money was already taken at the till; the gateway enforced the remaining
        // balance locally. Refusing it here would only lose a real payment, so a late or
        // overlapping sync payment is recorded (and logged) instead of rejected.
        enforceRemaining: false,
      });
      // The closing payment names the kind; earlier partial payments follow the order, so they are re-booked with it.
      await this.markReceiptKind(tenantId, deviceId, dto, clientOrderId, payload.receiptKind);
    } catch (error) {
      this.logger.error(
        `Failed to apply order.payment_recorded.offline for clientOrderId=${clientOrderId} clientPaymentId=${clientPaymentId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      throw error;
    }
  }

  /**
   * Mirrors a void the Site Gateway performed locally (split bill: one share undone while the
   * order was still open). Delegates to PaymentService.voidPayment, which is idempotent (an
   * already-voided payment is a no-op) and tenant-scoped on the resolved `tenantId`, never
   * payload.tenantId. It runs with the `sync` option: the gateway is authoritative for its own
   * void, so an order the cloud already closed (the captures overtook the void in the outbox)
   * is reversed rather than refused — see voidPayment's doc comment.
   *
   * Two outcomes are split on whether a retry could ever help:
   *  - NotFound while the ORDER is not on the cloud yet, and transient errors, are rethrown, so
   *    the outbox retries until they arrive. A payment unknown on an order the cloud HAS was
   *    captured before this void in the order's queue and refused; it is audited and refused
   *    422 (review D2) so it dead-letters instead of blocking the bill.
   *  - A malformed event (no/invalid clientPaymentId) or a payment belonging to a different
   *    order can never succeed. Retrying would only burn the outbox's attempts and leave the
   *    row undelivered with nothing on record, so it is written to audit_logs as
   *    `sync.event_rejected` and acknowledged as `rejected` (see ingestEvent).
   *
   * The audit actor is the AUTHENTICATED device, never the body's `gatewayId`.
   */
  private async applyOrderPaymentVoidedOffline(
    tenantId: string,
    deviceId: string,
    dto: SyncEventDto
  ): Promise<ApplyOutcome> {
    const payload = dto.payload as unknown as OrderPaymentVoidedOfflinePayload;
    const clientOrderId = payload.clientOrderId ?? dto.aggregateId;
    if (!payload.clientPaymentId || !UUID_RE.test(payload.clientPaymentId)) {
      return { rejected: 'missing_or_invalid_client_payment_id' };
    }
    await this.authorizeOfflineVoid(tenantId, deviceId, dto, payload, 'payments.void');
    try {
      await this.paymentService.voidPayment(payload.clientPaymentId, tenantId, {
        employeeId: payload.employeeId ?? undefined,
        reason: payload.reason ?? undefined,
        sync: { deviceId, expectedOrderId: clientOrderId },
      });
      return {};
    } catch (error) {
      if (error instanceof PaymentOrderMismatchError) {
        return { rejected: 'payment_belongs_to_other_order' };
      }
      if (
        error instanceof PaymentNotFoundError &&
        (await this.orderExists(tenantId, clientOrderId))
      ) {
        // Same reasoning as the item void: the capture preceded this void in the order's queue
        // and was refused, so it will never arrive. Only an order still missing is a retry.
        return this.refuseVoid(tenantId, deviceId, dto, 'payment_not_on_cloud');
      }
      this.logger.error(
        `Failed to apply order.payment_voided.offline for clientOrderId=${clientOrderId} clientPaymentId=${payload.clientPaymentId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      throw error;
    }
  }

  /**
   * Mirrors an item the POS removed from a still-open bill on the Site Gateway (final review
   * C1: the removal used to reach the cloud only, so the gateway kept charging for it). Delegates
   * to OrderService.voidItem under the resolved `tenantId`, never payload.tenantId. voidItem is
   * idempotent on an already-voided item even after the order has closed, so a redelivery is a
   * no-op.
   *
   * Outcomes, split on whether a retry could ever help (same rule as the payment void):
   *  - NotFound for the ORDER (its `order.created.offline` has not landed yet) and transient
   *    errors are rethrown, so the outbox retries until they arrive.
   *  - An item unknown on an order the cloud has (OrderItemNotFoundError) will never arrive:
   *    the gateway delivers an order's events in order, so its `order.item_added.offline` came
   *    first and was refused (review D2). Audited and answered 422 so the outbox dead-letters it
   *    where an operator sees it, instead of a 404 that blocked the whole bill forever.
   *  - A malformed event (no/invalid clientItemId), or an order the cloud no longer has open
   *    (OrderNotOpenError), can never apply; it is recorded as `sync.event_rejected` and
   *    acknowledged as `rejected`. The gateway refuses item voids on a closed bill, so the
   *    second case means the two sides disagree and needs a person, not more retries.
   */
  private async applyOrderItemVoidedOffline(
    tenantId: string,
    deviceId: string,
    dto: SyncEventDto
  ): Promise<ApplyOutcome> {
    const payload = dto.payload as unknown as OrderItemVoidedOfflinePayload;
    const clientOrderId = payload.clientOrderId ?? dto.aggregateId;
    if (!payload.clientItemId || !UUID_RE.test(payload.clientItemId)) {
      return { rejected: 'missing_or_invalid_client_item_id' };
    }
    // Ruling: a line not yet sent is taken back with orders.add_item; one already in the kitchen
    // needs orders.cancel_sent_item. The gateway judged which at void time and records it as
    // `wasSent`; that is the key checked against the signed assertion. An event without the flag
    // (queued before it existed) is judged as the stricter, sent case.
    const wasSent = payload.wasSent !== false;
    const permissionKey = wasSent ? 'orders.cancel_sent_item' : 'orders.add_item';
    await this.authorizeOfflineVoid(tenantId, deviceId, dto, payload, permissionKey);
    try {
      await this.orderService.voidItem(clientOrderId, payload.clientItemId, {
        tenantId,
        employeeId: payload.employeeId ?? undefined,
        reason: payload.reason ?? undefined,
        // No expectedRevision: an offline-queued event has no cloud revision to lock against.
        expectedRevision: undefined,
        // A `wasSent:false` claim is cross-checked against the cloud's own copy: the claim
        // allow-lists 'pending' only, so a line the cloud already sees in the kitchen is refused.
        // The outbox delivers an order's events in order, so a cloud status past pending means
        // the gateway's sent event preceded this void and the claim is wrong.
        allowSent: wasSent,
      });
      // Present only when this void closed the bill (it was reduced to what is already paid).
      await this.markReceiptKind(tenantId, deviceId, dto, clientOrderId, payload.receiptKind);
      return {};
    } catch (error) {
      if (error instanceof OrderNotOpenError) {
        return { rejected: 'order_not_open' };
      }
      if (error instanceof ForbiddenException) {
        return this.refuseVoid(tenantId, deviceId, dto, 'item_already_sent_on_cloud');
      }
      if (error instanceof ItemHasPaymentError) {
        // A payment already pays (part of) this line on the cloud, and no retry changes that until
        // the payment is voided. Left as a bare 409 it was not mapped here and the generic rethrow
        // below made it look like any other failure; this is audited and refused 422, so the
        // outbox dead-letters it where a person reconciles the two sides.
        return this.refuseVoid(tenantId, deviceId, dto, 'item_paid_on_cloud');
      }
      if (error instanceof OrderItemNotFoundError) {
        // The order is here and the item is not: the gateway sends an order's events in order,
        // so the item's add came before this void and was refused (dead-lettered). Retrying
        // can't help, and a 404 would be retried forever at the head of the order's queue.
        return this.refuseVoid(tenantId, deviceId, dto, 'item_not_on_cloud');
      }
      this.logger.error(
        `Failed to apply order.item_voided.offline for clientOrderId=${clientOrderId} clientItemId=${payload.clientItemId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      throw error;
    }
  }

  /**
   * Defence in depth for the offline voids. The gateway refuses a void unless the till presents a
   * cloud-signed employee assertion, and writes that assertion into the event. The device
   * credential that delivers the event is a till, not a person, so the cloud verifies the same
   * signed statement: signature, the AUTHENTICATED tenant (an employee of another tenant fails),
   * that it names the event's employee, that the void happened inside its validity window, and
   * the permission as asserted at void time. The employee and tenant must also still be active.
   *
   * Every refusal throws 422 after auditing it (refuseVoid). The employee id is UUID-checked
   * before anything reaches a query: employees.id is a uuid column, and a malformed id would be a
   * Postgres error, i.e. an endless retry rather than an answer.
   */
  private async authorizeOfflineVoid(
    tenantId: string,
    deviceId: string,
    dto: SyncEventDto,
    payload: OfflineVoidActor,
    permissionKey: 'payments.void' | 'orders.cancel_sent_item' | 'orders.add_item'
  ): Promise<void> {
    const employeeId = payload.employeeId;
    if (!employeeId || !UUID_RE.test(employeeId)) {
      return this.refuseVoid(tenantId, deviceId, dto, 'missing_or_invalid_employee_id');
    }
    if (typeof payload.employeeAssertion !== 'string' || !payload.employeeAssertion) {
      return this.refuseVoid(tenantId, deviceId, dto, 'missing_employee_assertion');
    }
    const at = parseEventTime(dto.occurredAt);
    if (!at) {
      return this.refuseVoid(
        tenantId,
        deviceId,
        dto,
        'employee_assertion_invalid',
        'NO_OCCURRED_AT'
      );
    }
    const verified = this.assertions.verify(payload.employeeAssertion, {
      tenantId,
      employeeId,
      at,
    });
    if (!verified.ok) {
      return this.refuseVoid(
        tenantId,
        deviceId,
        dto,
        'employee_assertion_invalid',
        verified.reason
      );
    }
    // The permission AS ASSERTED at void time -- not today's RBAC, which may have changed since.
    if (!verified.permissions.has(permissionKey)) {
      return this.refuseVoid(tenantId, deviceId, dto, 'employee_not_permitted', permissionKey);
    }
    // But a deactivated employee (or a suspended tenant) is refused even inside the window: the
    // assertion is a 12-hour bearer statement and cannot be revoked on the gateway.
    const active = await this.assertions.findActiveEmployee(tenantId, employeeId);
    if (!active) {
      return this.refuseVoid(tenantId, deviceId, dto, 'employee_inactive');
    }
    // A PIN, role or deactivation change after the assertion was issued ends it for every void that
    // happened from that moment on. A void that happened BEFORE the change was legitimate when it
    // was made (the gateway was offline) and still applies. The gateway's clock is not the cloud's,
    // so a void within CLOCK_SKEW_TOLERANCE_MS after the change is still given the benefit of the
    // doubt (shortcut: a few minutes of window, tighten when gateways sync time).
    const changedAt = active.credentialsChangedAt;
    if (
      changedAt &&
      changedAt > verified.issuedAt &&
      at.getTime() >= changedAt.getTime() + CLOCK_SKEW_TOLERANCE_MS
    ) {
      return this.refuseVoid(tenantId, deviceId, dto, 'employee_credentials_changed');
    }
  }

  /**
   * Records an authorization refusal and answers 422 in cloud-api's error envelope. Deliberately
   * NOT the 2xx `rejected` ack used for malformed events: the gateway's outbox counts a 2xx as
   * delivered, so the operator would never see that the gateway voided something the cloud did
   * not. A 422 with the cloud envelope is a refusal the outbox dead-letters after its retries,
   * and the dead-letter list on the gateway's admin page is where a person reconciles it. No inbox
   * row is written, so each delivery attempt is audited until the outbox gives up.
   */
  private async refuseVoid(
    tenantId: string,
    deviceId: string,
    dto: SyncEventDto,
    reason: string,
    detail?: string
  ): Promise<never> {
    return this.refuseEvent(tenantId, deviceId, dto, 'SYNC_VOID_REFUSED', reason, detail);
  }

  /**
   * Shared by every refusal that must reach the operator: audit `sync.event_rejected`, then 422
   * in the cloud envelope (`<code>: <reason>`), which the gateway's outbox dead-letters.
   */
  private async refuseEvent(
    tenantId: string,
    deviceId: string,
    dto: SyncEventDto,
    code: string,
    reason: string,
    detail?: string
  ): Promise<never> {
    this.logger.warn(
      `Refused sync event ${dto.eventId} (${dto.eventType}): ${reason}${detail ? ` (${detail})` : ''}`
    );
    await this.db.insert(schema.auditLogs).values({
      tenantId,
      actorType: 'device',
      actorId: deviceId,
      action: 'sync.event_rejected',
      resourceType: 'sync_event',
      resourceId: dto.eventId,
      metadata: {
        eventType: dto.eventType,
        aggregateId: dto.aggregateId,
        reason,
        detail: detail ?? null,
        // When it happened on the gateway: what an operator needs to judge a refused void, which the
        // gateway's dead-letter list can requeue once the cause is fixed.
        occurredAt: dto.occurredAt ?? null,
        claimedGatewayId: dto.gatewayId ?? null,
        payload: auditPayload(dto),
      },
    });
    throw new UnprocessableEntityException(`${code}: ${reason}`);
  }

  /**
   * Durable, queryable record of an event dropped because no retry could apply it.
   *
   * The inbox row and the audit row are written in ONE transaction, inbox first: a
   * redelivery of an already-rejected event hits the inbox conflict and writes no
   * second audit row, and a failure of either insert rolls both back so the retry
   * starts clean.
   */
  private async recordRejectedEvent(
    tenantId: string,
    deviceId: string,
    dto: SyncEventDto,
    reason: string,
    kind?: { status: 'rejected' | 'ignored'; action?: string; snapshotRequired: boolean }
  ): Promise<SyncIngestResult> {
    return this.db.transaction(async (tx: any) => {
      const inserted = await this.insertInboxRow(tx, tenantId, dto);
      if (!inserted) return { status: 'duplicate', eventId: dto.eventId };
      this.logger.warn(`Rejected sync event ${dto.eventId} (${dto.eventType}): ${reason}`);
      await tx.insert(schema.auditLogs).values({
        tenantId,
        actorType: 'device',
        actorId: deviceId,
        action: kind?.action ?? 'sync.event_rejected',
        resourceType: 'sync_event',
        resourceId: dto.eventId,
        metadata: {
          eventType: dto.eventType,
          aggregateId: dto.aggregateId,
          reason,
          // The gateway's self-declared id, unverified — kept for correlation only.
          claimedGatewayId: dto.gatewayId ?? null,
          payload: auditPayload(dto),
        },
      });
      // The other plain rejections keep their body (the reason is in the audit row); an unknown
      // type also tells the gateway why, so its rejected log is readable.
      if (!kind) {
        return {
          status: 'rejected',
          eventId: dto.eventId,
          ...(reason === 'unsupported_event_type' ? { reason } : {}),
        };
      }
      return {
        status: kind.status,
        eventId: dto.eventId,
        reason,
        ...(kind.snapshotRequired ? { snapshotRequired: true } : {}),
      };
    });
  }

  /**
   * Whether the event's order is on the cloud under the AUTHENTICATED tenant. A malformed id is
   * reported as present: no order can ever arrive under it, so it must not be a retry (and it
   * must not reach the uuid column as a query parameter, which would be a 500, i.e. a retry).
   */
  private async orderExists(tenantId: string, orderId: string | undefined): Promise<boolean> {
    if (!orderId || !UUID_RE.test(orderId)) return true;
    const rows = await this.db
      .select({ id: schema.orders.id })
      .from(schema.orders)
      .where(and(eq(schema.orders.id, orderId), eq(schema.orders.tenantId, tenantId)))
      .limit(1);
    return rows.length > 0;
  }

  /** Records the event in the dedup inbox; false when (tenant, eventId) was already there. */
  private async insertInboxRow(db: any, tenantId: string, dto: SyncEventDto): Promise<boolean> {
    const inserted = await db
      .insert(schema.syncInboxEvents)
      .values({
        tenantId,
        eventId: dto.eventId,
        gatewayId: dto.gatewayId,
        aggregateType: dto.aggregateType,
        aggregateId: dto.aggregateId,
        eventType: dto.eventType,
        payload: withoutBearer(dto.payload),
        occurredAt: dto.occurredAt ? new Date(dto.occurredAt) : undefined,
      })
      .onConflictDoNothing({
        target: [schema.syncInboxEvents.tenantId, schema.syncInboxEvents.eventId],
      })
      .returning({ id: schema.syncInboxEvents.id });
    return inserted.length > 0;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
