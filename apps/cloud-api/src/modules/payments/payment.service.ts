import { errorMessage } from '../../common/errors';
import { formatMinorExact } from '../../common/money';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Inject } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { licenceRefusal } from '../licence/licence-refusal';
import type { RequestLicence } from '../licence/licence-state.service';
import * as schema from '../../database/schema';
import { and, count, desc, eq, gte, isNull, lte, sql } from 'drizzle-orm';
import { closeOrderIfFullyPaid, orderIsOpen } from '../orders/close-order';
import { loadItemBalances } from '../orders/item-balances';
import { NotificationsService } from '../notifications/notifications.service';
import { InventoryService } from '../inventory/inventory.service';

/**
 * The payment id an HTTP capture gets from its Idempotency-Key: the same (tenant, key) always
 * yields the same id, so payments.id (the primary key) is what makes a retry or a concurrent
 * duplicate a replay of the first capture instead of a second payment. The interceptor's own
 * row cannot do it: it is written before the payment and answered after, and a retry that finds
 * it without a response (in flight, or the process died in between) must run the handler.
 * An empty tenant or key would collapse unrelated requests onto one id, so it throws.
 */
export function paymentIdForIdempotencyKey(tenantId: string, key: string): string {
  if (!tenantId || !key) throw new Error('paymentIdForIdempotencyKey needs a tenant and a key');
  const h = createHash('sha256').update(`payment.capture:${tenantId}:${key}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/**
 * A synced void names a payment that belongs to a different order than the
 * event's. Retrying cannot fix that, so the sync layer records and drops it
 * rather than letting the outbox retry it forever.
 */
export class PaymentOrderMismatchError extends ConflictException {
  constructor() {
    super('Plaćanje ne pripada ovoj narudžbi');
  }
}

/**
 * voidPayment found no such payment under this tenant. Still a 404 over HTTP; a distinct class so
 * the sync path can ask whether the payment's ORDER is on the cloud (then the capture was refused
 * and will never arrive, review D2) or not yet (retry).
 */
export class PaymentNotFoundError extends NotFoundException {
  constructor() {
    super('Plaćanje nije pronađeno');
  }
}

/** Partial unique index from migration 0045: at most one `open` cash session per location. */
const ONE_OPEN_SESSION_INDEX = 'cash_sessions_one_open_per_location_idx';

/**
 * A second open shift for a location that already has one. 409 with a code the till switches on:
 * it is not a failure there, the shift the cashier wanted is open — it just was not this call that
 * opened it.
 */
export class CashSessionAlreadyOpenError extends ConflictException {
  constructor() {
    super({
      code: 'CASH_SESSION_ALREADY_OPEN',
      message: 'Smena je već otvorena na ovom lokalu. Kliknite Proveri ponovo.',
    });
  }
}

/** True only for the unique violation of the payments primary key; other 23505s are not ours. */
function isPaymentPkViolation(err: unknown): boolean {
  for (const e of [err, (err as any)?.cause]) {
    if (e && (e as any).code === '23505') {
      const constraint = (e as any).constraint ?? '';
      const message = String((e as any).message ?? '');
      if (constraint === 'payments_pkey' || message.includes('payments_pkey')) return true;
    }
  }
  return false;
}

/** True for the unique violation of ONE_OPEN_SESSION_INDEX; drizzle may wrap it in `cause`. */
function isOneOpenSessionViolation(err: unknown): boolean {
  for (const e of [err, (err as any)?.cause]) {
    if (e && (e as any).code === '23505') {
      const constraint = (e as any).constraint ?? '';
      const message = String((e as any).message ?? '');
      if (constraint === ONE_OPEN_SESSION_INDEX || message.includes(ONE_OPEN_SESSION_INDEX)) {
        return true;
      }
    }
  }
  return false;
}

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);

  constructor(
    @Inject('DRIZZLE_DB') private db: any,
    // Optional so a raw `new PaymentService(db)` keeps working in unit tests
    // that don't care about notifications; Nest DI always supplies the real
    // singleton via PaymentsModule's NotificationsModule import. The single
    // call site guards with `this.notifications?.`.
    private readonly notifications?: NotificationsService,
    // Same optionality reasoning as `notifications` — Nest DI supplies the
    // real singleton via PaymentsModule's InventoryModule import.
    private readonly inventory?: InventoryService
  ) {}

  async createMethod(data: {
    tenantId: string;
    code: string;
    name: string;
    type?: string;
    requiresReference?: boolean;
    displayOrder?: number;
    settings?: Record<string, unknown>;
  }) {
    // Jedinstven (tenantId, code) indeks — proveri pre umetanja za prijateljsku grešku.
    const existing = await this.db
      .select()
      .from(schema.paymentMethods)
      .where(
        and(
          eq(schema.paymentMethods.tenantId, data.tenantId),
          eq(schema.paymentMethods.code, data.code)
        )
      )
      .limit(1);
    if (existing.length) {
      throw new BadRequestException(`Način plaćanja sa kodom '${data.code}' već postoji`);
    }

    const now = new Date();
    const [method] = await this.db
      .insert(schema.paymentMethods)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
        code: data.code,
        name: data.name,
        type: (data.type ?? 'cash') as any,
        isActive: true,
        requiresReference: data.requiresReference ?? false,
        displayOrder: data.displayOrder ?? 0,
        settings: data.settings ?? {},
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return method;
  }

  async listMethods(tenantId: string, activeOnly = true) {
    const where = activeOnly
      ? and(eq(schema.paymentMethods.tenantId, tenantId), eq(schema.paymentMethods.isActive, true))
      : eq(schema.paymentMethods.tenantId, tenantId);
    return this.db
      .select()
      .from(schema.paymentMethods)
      .where(where)
      .orderBy(schema.paymentMethods.displayOrder);
  }

  async capturePayment(data: {
    /**
     * Optional client-generated durable id (Phase 2 offline slice — Site Gateway's local-first
     * payment capture, see docs/superpowers/specs/2026-08-18-offline-order-creation.md "Offline
     * payment capture"). When set, `capturePayment` is idempotent on this id: a retried call
     * (e.g. a redelivered `order.payment_recorded.offline` sync event) returns the
     * already-captured payment instead of inserting a second one. When omitted, behaves exactly
     * as before (cloud-direct payment capture from pos-web) with a server-generated random id.
     */
    id?: string;
    tenantId: string;
    locationId: string;
    orderId: string;
    paymentMethodId?: string;
    methodType?: string;
    amountMinor: number;
    tipMinor?: number;
    currency?: string;
    reference?: string;
    employeeId?: string;
    cashSessionId?: string;
    allocations?: Array<{ orderItemId?: string; amountMinor: number }>;
    /**
     * Default true: the payment may not exceed what is still owed and the order
     * must be open (split bill — two terminals paying the same remainder must
     * not both succeed). The offline sync path passes false: that money was
     * already taken at the till, so recording it beats losing it.
     */
    enforceRemaining?: boolean;
    /**
     * Set while the licence is genuinely expired: the till may still take the money for a bill that
     * was already sent to the kitchen, but not for a new one (draft/open would start new work).
     */
    lapsedFinish?: boolean;
    /** The licence behind lapsedFinish, so the 402 names the real reason (expired vs blocked). */
    licence?: Pick<RequestLicence, 'state' | 'reason'>;
  }) {
    // Idempotency short-circuit: a redelivered/retried capture with the same
    // client id must resolve to exactly one payment — but ONLY if that
    // existing row truly is the same payment (same tenant AND same order).
    // Without this check, an attacker (or a buggy retry) supplying an id that
    // happens to collide with another tenant's/order's payment would silently
    // receive that other payment's data back — a cross-tenant IDOR via the
    // idempotency path. A same-id collision against a different tenant/order
    // is a real conflict, not a safe no-op.
    const replayExisting = async (): Promise<ReturnType<typeof this.findPayment> | null> => {
      const [existing] = await this.db
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.id, data.id!))
        .limit(1);
      if (!existing) return null;
      if (existing.tenantId !== data.tenantId || existing.orderId !== data.orderId) {
        throw new ConflictException(
          'Plaćanje sa ovim ID-jem već postoji za drugog tenanta ili drugu narudžbu'
        );
      }
      // Same id but a different payment (HTTP is guarded by the body hash; sync and direct
      // callers are not): a replay must never hand back money that is not what was asked for.
      if (
        existing.amountMinor !== data.amountMinor ||
        existing.methodType !== (data.methodType ?? 'cash') ||
        existing.locationId !== data.locationId ||
        (existing.cashSessionId ?? null) !== (data.cashSessionId ?? null)
      ) {
        throw new ConflictException('Plaćanje sa ovim ID-jem već postoji sa drugim podacima');
      }
      // A payment that paid specific lines is not "the same payment" when asked again with other
      // lines. One stored as a whole-amount row matches any request: that is also what an offline
      // payment whose attribution was unusable falls back to, and its redelivery must replay.
      const stored = await this.db
        .select({
          orderItemId: schema.paymentAllocations.orderItemId,
          amountMinor: schema.paymentAllocations.amountMinor,
        })
        .from(schema.paymentAllocations)
        .where(eq(schema.paymentAllocations.paymentId, existing.id));
      const storedItems = stored.filter((a: any) => a.orderItemId);
      if (storedItems.length) {
        const key = (a: { orderItemId?: string | null; amountMinor: number }) =>
          `${a.orderItemId}:${a.amountMinor}`;
        const want = (data.allocations ?? []).map(key).sort().join('|');
        if (want !== storedItems.map(key).sort().join('|')) {
          throw new ConflictException('Plaćanje sa ovim ID-jem već postoji sa drugim stavkama');
        }
      }
      return this.findPayment(existing.id, data.tenantId);
    };
    if (data.id) {
      const replay = await replayExisting();
      if (replay) return replay;
    }
    if (data.amountMinor <= 0)
      throw new BadRequestException('Iznos plaćanja mora biti veći od nule');
    // Reference integrity: lokacija mora da pripada tenantu (sprečava kreiranje
    // plaćanja za lokaciju drugog tenanta).
    await this.assertLocationBelongsToTenant(this.db, data.locationId, data.tenantId);
    const order = await this.ensureOrder(data.orderId, data.tenantId);
    // 'open' is an existing bill whose items were not sent (e.g. drinks only): it may be paid and
    // closed, but not sent to the kitchen. 'draft' is a bill not yet started and stays locked.
    if (
      data.lapsedFinish &&
      !['open', 'sent', 'in_progress', 'ready', 'served'].includes(order.status)
    ) {
      throw licenceRefusal(data.licence ?? { state: 'EXPIRED', reason: 'expired' });
    }
    if (data.paymentMethodId) {
      // paymentMethodId comes from the body: verify the owner before writing it.
      const [method] = await this.db
        .select({ id: schema.paymentMethods.id })
        .from(schema.paymentMethods)
        .where(
          and(
            eq(schema.paymentMethods.id, data.paymentMethodId),
            eq(schema.paymentMethods.tenantId, data.tenantId)
          )
        )
        .limit(1);
      if (!method) throw new BadRequestException('Način plaćanja ne pripada ovom tenantu');
    }
    const now = new Date();

    let paymentId: string;
    try {
      paymentId = await this.captureInTransaction(data, order, now);
    } catch (error) {
      // The primary key on payments.id is the claim: two calls with the same id both pass the
      // read above, and the loser of the INSERT lands here once the winner has committed. It
      // gets the winner's payment, not a 500 and not a second payment.
      if (data.id && isPaymentPkViolation(error)) {
        const replay = await replayExisting();
        if (replay) return replay;
      }
      throw error;
    }

    return this.findPayment(paymentId, data.tenantId);
  }

  private async captureInTransaction(data: any, order: any, now: Date): Promise<string> {
    return this.db.transaction(async (tx: any) => {
      const [payment] = await tx
        .insert(schema.payments)
        .values({
          id: data.id ?? crypto.randomUUID(),
          tenantId: data.tenantId,
          locationId: data.locationId,
          orderId: data.orderId,
          paymentMethodId: data.paymentMethodId,
          methodType: (data.methodType ?? 'cash') as any,
          status: 'captured',
          amountMinor: data.amountMinor,
          tipMinor: data.tipMinor ?? 0,
          currency: data.currency ?? order.currency ?? 'RSD',
          reference: data.reference,
          employeeId: data.employeeId,
          cashSessionId: data.cashSessionId,
          capturedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const allocationRows = await this.resolveAllocations(tx, data, payment.id);
      await tx.insert(schema.paymentAllocations).values(
        allocationRows.map((a) => ({
          id: crypto.randomUUID(),
          tenantId: data.tenantId,
          paymentId: payment.id,
          orderId: data.orderId,
          orderItemId: a.orderItemId,
          amountMinor: a.amountMinor,
          createdAt: now,
        }))
      );

      if (data.cashSessionId && (data.methodType ?? 'cash') === 'cash') {
        await this.createCashMovement(
          {
            cashSessionId: data.cashSessionId,
            // WITHOUT THIS the movement crossed tenants. `cashSessionId` is
            // client-supplied, and `ensureCashSession`'s predicate is
            // conditional — with no tenant it matches on id alone. The location
            // is checked above and the order below, but the cash session was
            // taken on trust, so a caller in one tenant who knew a session id
            // from another wrote a `sale` movement into that tenant's drawer,
            // corrupting its expected cash and, if the session was already
            // closed, stamping `reconciliationStaleAt` on it.
            tenantId: data.tenantId,
            type: 'sale',
            amountMinor: data.amountMinor,
            paymentId: payment.id,
            employeeId: data.employeeId,
            note: 'Gotovinska uplata za narudžbu',
          },
          tx
        );
      }

      // The claim runs last on purpose: when it throws, the payment row,
      // allocations and cash movement above roll back with it, so a refused
      // overpayment leaves no trace.
      await this.claimOrderPayment(tx, {
        orderId: data.orderId,
        tenantId: data.tenantId,
        paymentId: payment.id,
        amountMinor: data.amountMinor,
        tipMinor: data.tipMinor ?? 0,
        enforceRemaining: data.enforceRemaining ?? true,
      });

      return payment.id;
    });
  }

  /**
   * The allocation rows of one payment. Without `allocations` this is the old shape: ONE row for
   * the whole amount, naming no line (seed, demo, offline sync still send that).
   *
   * With them (split by items) the payment pays specific lines, and everything is decided inside
   * the capture transaction:
   *  - the ORDER ROW is claimed first (a conditional UPDATE, the same lock claimOrderPayment,
   *    addItem, voidItem, updateItemQuantity and applyDiscount take), so two payers on one line,
   *    or a payer and a line void, are serialised. That UPDATE is the claim: the balances are read
   *    only after it, so the loser of a race sees the winner's allocations. A per-line counter
   *    column was rejected: what a line may take depends on the whole bill (the order-level
   *    discount is spread over all lines), so a counter would be rewritten on every discount;
   *    deriving it from captured payments also makes a payment void free the lines for nothing.
   *  - the amounts must add up to the payment (tip is outside), every line must belong to this
   *    order and tenant and be live, and each line may take at most its remaining balance.
   * `enforceRemaining: false` (offline sync, money already taken) never refuses: an invalid
   * attribution is dropped to the plain whole-amount row, an over-allocated line is kept and
   * audited, because losing a payment is worse than a wrong line attribution.
   */
  private async resolveAllocations(
    tx: any,
    data: any,
    paymentId: string
  ): Promise<Array<{ orderItemId?: string; amountMinor: number }>> {
    const requested: Array<{ orderItemId?: string; amountMinor: number }> = data.allocations ?? [];
    const whole = [{ amountMinor: data.amountMinor as number }];
    if (!requested.length) return whole;
    const enforce: boolean = data.enforceRemaining ?? true;

    const discard = async (reason: string) => {
      await tx.insert(schema.auditLogs).values({
        tenantId: data.tenantId,
        actorType: 'system',
        action: 'payment.allocations_discarded',
        resourceType: 'payment',
        resourceId: paymentId,
        locationId: data.locationId,
        metadata: { reason, orderId: data.orderId, requested },
      });
      return whole;
    };

    const shapeError = this.allocationShapeError(requested, data.amountMinor);
    if (shapeError) {
      if (enforce) throw new BadRequestException(shapeError);
      return discard(shapeError);
    }

    const [claimed] = await tx
      .update(schema.orders)
      .set({ updatedAt: new Date() })
      .where(
        and(
          eq(schema.orders.id, data.orderId),
          eq(schema.orders.tenantId, data.tenantId),
          ...(enforce ? [orderIsOpen()] : [])
        )
      )
      .returning({ id: schema.orders.id });
    if (!claimed) {
      throw new ConflictException('Iznos premašuje preostali dug ili je narudžba zatvorena');
    }

    const balances = (await loadItemBalances(tx, data)) ?? [];
    const remaining = new Map(balances.map((b) => [b.orderItemId, b.remainingMinor]));
    const asked = new Map<string, number>();
    for (const a of requested) {
      asked.set(a.orderItemId!, (asked.get(a.orderItemId!) ?? 0) + a.amountMinor);
    }
    const unknown = [...asked.keys()].filter((id) => !remaining.has(id));
    if (unknown.length) {
      const message = 'Stavka ne pripada ovoj narudžbi ili je stornirana';
      if (enforce) throw new BadRequestException(message);
      return discard(message);
    }
    const over = [...asked].filter(([id, amount]) => amount > remaining.get(id)!);
    if (over.length) {
      if (enforce) {
        throw new ConflictException('Stavka je već plaćena u tom iznosu ili većem delom');
      }
      await tx.insert(schema.auditLogs).values({
        tenantId: data.tenantId,
        actorType: 'system',
        action: 'order.overpaid',
        resourceType: 'order',
        resourceId: data.orderId,
        locationId: data.locationId,
        metadata: {
          paymentId,
          scope: 'item',
          items: over.map(([id, amount]) => ({
            orderItemId: id,
            askedMinor: amount,
            remainingMinor: remaining.get(id),
          })),
        },
      });
    }
    return requested;
  }

  private allocationShapeError(
    allocations: Array<{ orderItemId?: string; amountMinor: number }>,
    amountMinor: number
  ): string | null {
    if (
      allocations.some(
        (a) => !a.orderItemId || !Number.isInteger(a.amountMinor) || a.amountMinor <= 0
      )
    ) {
      return 'Svaka alokacija mora imati stavku i iznos veći od nule';
    }
    const sum = allocations.reduce((s, a) => s + a.amountMinor, 0);
    if (sum !== amountMinor) return 'Zbir alokacija mora biti jednak iznosu plaćanja';
    return null;
  }

  /**
   * Detalj plaćanja sa alokacijama.
   * Ako je dat `tenantId`, vraća plaćanje samo ako pripada TOM tenantu —
   * isti IDOR-safety razlog kao OrderService.findById's tenantId param
   * (sprečava zaposlenog jednog tenanta da po pogađanom/poznatom ID-u čita
   * plaćanje drugog tenanta).
   */
  async findPayment(id: string, tenantId: string) {
    const predicates = [eq(schema.payments.id, id), eq(schema.payments.tenantId, tenantId)];
    const [payment] = await this.db
      .select()
      .from(schema.payments)
      .where(and(...predicates))
      .limit(1);
    if (!payment) throw new NotFoundException('Plaćanje nije pronađeno');
    const allocations = await this.db
      .select()
      .from(schema.paymentAllocations)
      .where(eq(schema.paymentAllocations.paymentId, id));
    return { ...payment, allocations };
  }

  /**
   * `tenantId` is REQUIRED here, unlike the optional `tenantId?` used by the
   * other read paths on this service, and the difference is deliberate.
   *
   * This method used to take only `locationId`, and the controller never read
   * `request.tenantId` at all — so a caller authenticated in one tenant who
   * knew a location id belonging to another read that tenant's payments:
   * amounts, references, statuses. Location ids arrive from the client and are
   * not authorization.
   *
   * Optional would have re-permitted exactly that, silently, the moment a
   * caller was written without it. Required makes the omission a compile
   * error. The same applies to `countPayments` below, which feeds the
   * pagination envelope beside this list: scoping one and not the other still
   * leaks the SIZE of another tenant's takings.
   */
  async listPayments(filters: {
    locationId: string;
    tenantId: string;
    orderId?: string;
    status?: string;
    page?: number;
    pageSize?: number;
  }) {
    const predicates = [
      eq(schema.payments.locationId, filters.locationId),
      eq(schema.payments.tenantId, filters.tenantId),
    ];
    if (filters.orderId) predicates.push(eq(schema.payments.orderId, filters.orderId));
    if (filters.status) predicates.push(eq(schema.payments.status, filters.status as any));

    const page = this.clampPage(filters.page);
    const pageSize = this.clampPageSize(filters.pageSize);
    return this.db
      .select()
      .from(schema.payments)
      .where(and(...predicates))
      .orderBy(desc(schema.payments.createdAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
  }

  async countPayments(filters: {
    locationId: string;
    tenantId: string;
    orderId?: string;
    status?: string;
  }) {
    const predicates = [
      eq(schema.payments.locationId, filters.locationId),
      eq(schema.payments.tenantId, filters.tenantId),
    ];
    if (filters.orderId) predicates.push(eq(schema.payments.orderId, filters.orderId));
    if (filters.status) predicates.push(eq(schema.payments.status, filters.status as any));
    const [row] = await this.db
      .select({ value: count() })
      .from(schema.payments)
      .where(and(...predicates));
    return Number(row?.value ?? 0);
  }

  async openCashSession(data: {
    tenantId: string;
    locationId: string;
    employeeId?: string;
    openingFloatMinor?: number;
    currency?: string;
    note?: string;
  }) {
    try {
      return await this.runOpenCashSession(data);
    } catch (err) {
      // The INSERT is the claim (migration 0045's partial unique index): a location that already
      // has an open shift — including one a parallel request opened a moment ago — refuses the
      // second. Mapped here, outside the transaction, because the violation aborted it.
      if (isOneOpenSessionViolation(err)) throw new CashSessionAlreadyOpenError();
      throw err;
    }
  }

  private runOpenCashSession(data: {
    tenantId: string;
    locationId: string;
    employeeId?: string;
    openingFloatMinor?: number;
    currency?: string;
    note?: string;
  }) {
    const now = new Date();
    return this.db.transaction(async (tx: any) => {
      // Reference integrity: lokacija mora da pripada tenantu (sprečava kreiranje
      // kase za lokaciju drugog tenanta — iako TenancyGuard već override-uje
      // tenantId iz JWT-a, ovaj check je defense-in-depth za slučajeve kada
      // se `openCashSession` poziva direktno iz servisa sa netačnim podacima).
      await this.assertLocationBelongsToTenant(tx, data.locationId, data.tenantId);

      const [session] = await tx
        .insert(schema.cashSessions)
        .values({
          id: crypto.randomUUID(),
          tenantId: data.tenantId,
          locationId: data.locationId,
          employeeId: data.employeeId,
          status: 'open',
          openingFloatMinor: data.openingFloatMinor ?? 0,
          currency: data.currency ?? 'RSD',
          openedAt: now,
          note: data.note,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      if ((data.openingFloatMinor ?? 0) > 0) {
        await this.createCashMovement(
          {
            cashSessionId: session.id,
            type: 'open_float',
            amountMinor: data.openingFloatMinor ?? 0,
            employeeId: data.employeeId,
            note: 'Početno stanje kase',
            tenantId: data.tenantId,
          },
          tx
        );
      }
      return session;
    });
  }

  async listCashSessions(filters: {
    locationId: string;
    tenantId: string;
    status?: string;
    page?: number;
    pageSize?: number;
  }) {
    const predicates = [
      eq(schema.cashSessions.locationId, filters.locationId),
      eq(schema.cashSessions.tenantId, filters.tenantId),
    ];
    if (filters.status) predicates.push(eq(schema.cashSessions.status, filters.status as any));
    const p = this.clampPage(filters.page);
    const size = this.clampPageSize(filters.pageSize);
    return this.db
      .select()
      .from(schema.cashSessions)
      .where(and(...predicates))
      .orderBy(desc(schema.cashSessions.openedAt))
      .limit(size)
      .offset((p - 1) * size);
  }

  async countCashSessions(filters: { locationId: string; tenantId: string; status?: string }) {
    const predicates = [
      eq(schema.cashSessions.locationId, filters.locationId),
      eq(schema.cashSessions.tenantId, filters.tenantId),
    ];
    if (filters.status) predicates.push(eq(schema.cashSessions.status, filters.status as any));
    const [row] = await this.db
      .select({ value: count() })
      .from(schema.cashSessions)
      .where(and(...predicates));
    return Number(row?.value ?? 0);
  }

  /**
   * Close a cash session: count the drawer, record the count as a movement, and
   * write the reconciliation figures onto the session.
   *
   * ATOMIC AND SINGLE-WINNER BY CONSTRUCTION — read this before rearranging.
   * The read-check-insert-update sequence used to run as four independent
   * statements outside a transaction, which had two distinct failure modes:
   *
   *   1. TOCTOU on the status check. Two concurrent closes both read
   *      `status = 'open'`, both passed the guard, and both proceeded — so the
   *      session ended up with TWO `close_count` movements (there is no unique
   *      constraint on `(cash_session_id, type)` to stop it) and the second
   *      UPDATE silently overwrote the first one's variance. The duplicate
   *      movements are exactly what the analytics cash report has to defend
   *      against on the read side with a `LEFT JOIN LATERAL ... LIMIT 1`.
   *   2. A crash between the movement insert and the session UPDATE left the
   *      session `open` but already carrying a `close_count` movement, which
   *      then corrupts `expectedCash()` for the retry.
   *
   * Both are fixed here by (a) running everything in one transaction, and
   * (b) making the session UPDATE itself the concurrency guard: it is
   * CONDITIONAL on `status = 'open'` and its returned row is checked, the same
   * claim idiom used by DeviceService.redeemPairingCode and KdsService.getBoard.
   * The claim runs BEFORE the movement insert on purpose — a loser of the race
   * must never write a movement — and because both live in the same
   * transaction, a failure in either rolls the other back.
   *
   * The earlier `status !== 'open'` check is kept only to produce the friendly
   * "Kasa nije otvorena" error on the ordinary (uncontended) path; it is NOT
   * what makes this safe.
   */
  async closeCashSession(
    id: string,
    data: { closingCountMinor: number; employeeId?: string; note?: string },
    tenantId: string
  ) {
    const { closed, expectedCashMinor, varianceMinor } = await this.db.transaction(
      async (tx: any) => {
        const session = await this.ensureCashSession(id, tx, tenantId);
        if (session.status !== 'open') throw new BadRequestException('Kasa nije otvorena');

        const expected = await this.expectedCash(id, session.openingFloatMinor, tx);
        const variance = data.closingCountMinor - expected;
        const now = new Date();

        const [claimed] = await tx
          .update(schema.cashSessions)
          .set({
            status: 'closed',
            closingCountMinor: data.closingCountMinor,
            expectedCashMinor: expected,
            varianceMinor: variance,
            closedAt: now,
            note: data.note ?? session.note,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.cashSessions.id, id),
              eq(schema.cashSessions.tenantId, tenantId),
              eq(schema.cashSessions.status, 'open')
            )
          )
          .returning();

        // Zero rows means a concurrent close won the race between our read and
        // this UPDATE. Bail out before inserting anything.
        if (!claimed) throw new ConflictException('Kasa je u međuvremenu zatvorena');

        await this.createCashMovement(
          {
            cashSessionId: id,
            type: 'close_count',
            amountMinor: data.closingCountMinor,
            employeeId: data.employeeId,
            note: data.note ?? 'Zaključno brojanje kase',
            tenantId,
            partOfClose: true,
          },
          tx
        );

        return { closed: claimed, expectedCashMinor: expected, varianceMinor: variance };
      }
    );

    // Deliberately AFTER the commit: this producer's contract (see
    // raiseCashDifferenceEvent) is that a notification-pipeline failure can
    // never fail a close that already committed. Inside the transaction it
    // could roll one back.
    await this.raiseCashDifferenceEvent(
      closed,
      varianceMinor,
      expectedCashMinor,
      data.closingCountMinor
    );

    return closed;
  }

  /**
   * Notification-engine producer for the `cash` category (Phase 6 §24, catalog
   * entry `cash.difference_above_limit`). Raised after the cash session row has
   * been written, and wrapped in try/catch so a notification-pipeline failure
   * can never fail the close that already committed — same contract as
   * InventoryService.raiseStockThresholdEvents.
   *
   * WHERE THE "LIMIT" COMES FROM — read this before changing the guard below.
   * There is deliberately NO hardcoded variance limit here, and none is
   * invented: no such column, tenant setting or config value exists in the
   * schema. The limit lives in the rule's own `conditions` field
   * (notification_rules.conditions), which is a first-class, already-implemented,
   * already-tenant-editable threshold mechanism — see
   * NotificationRuleEngineService.matchesConditions and the
   * PATCH /notifications/rules/:id API (UpdateNotificationRuleDto.conditions).
   * An operator sets e.g. `{ field: 'absVarianceMinor', op: 'gt', value: 5000 }`
   * and the engine suppresses everything below it with reason
   * 'conditions not met'. This producer's only job is therefore to emit the
   * raw, real numbers and let the configured rule decide.
   *
   * CONSEQUENCE OF THE DEFAULT: DEFAULT_RULE_CATALOG provisions this rule with
   * `conditions: {}`, which matches everything — so until an operator configures
   * a limit, EVERY close with a non-zero variance raises a `high` alert. The
   * `varianceMinor !== 0` guard below is the definitional minimum (a session
   * that counted exactly right has no difference at all), not a chosen
   * threshold. The rule is not locked, so it can be tuned or disabled.
   *
   * No recovery half: a cash session closes exactly once and the variance it
   * closed with is immutable, so the condition instance can never "clear" —
   * hence the per-session dedupKey and the catalog's cooldownSeconds: 0.
   */
  private async raiseCashDifferenceEvent(
    session: { id: string; tenantId?: string | null; locationId?: string | null },
    varianceMinor: number,
    expectedCashMinor: number,
    closingCountMinor: number
  ) {
    if (!this.notifications) return;
    if (varianceMinor === 0) return;
    if (!session?.tenantId) return;

    try {
      await this.notifications.raiseEvent({
        tenantId: session.tenantId,
        eventType: 'cash.difference_above_limit',
        dedupKey: `cash.difference_above_limit:${session.id}`,
        locationId: session.locationId ?? undefined,
        title: 'Razlika u kasi pri zatvaranju',
        // Mirrors apps/owner-mobile/src/utils/alertPresentation.ts's alertBody
        // rebuild of this same payload — see money.ts's header comment. The
        // OS push notification renders this exact string (the in-app list
        // re-derives it from the payload instead), so it must already be
        // formatted, not raw minor units.
        body: `${varianceMinor < 0 ? 'Manjak' : 'Višak'} ${formatMinorExact(Math.abs(varianceMinor))}. Prebrojano ${formatMinorExact(closingCountMinor)}, očekivano ${formatMinorExact(expectedCashMinor)}.`,
        payload: {
          cashSessionId: session.id,
          varianceMinor,
          absVarianceMinor: Math.abs(varianceMinor),
          expectedCashMinor,
          closingCountMinor,
        },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to raise cash.difference_above_limit for session ${session.id}: ${errorMessage(err)}`
      );
    }
  }

  async reconcileCashSession(id: string, tenantId: string) {
    const [reconciled] = await this.db
      .update(schema.cashSessions)
      .set({ status: 'reconciled', updatedAt: new Date() })
      .where(
        and(
          eq(schema.cashSessions.id, id),
          eq(schema.cashSessions.tenantId, tenantId),
          eq(schema.cashSessions.status, 'closed')
        )
      )
      .returning();

    if (!reconciled) {
      // Nothing was claimed. The scoped read says WHICH reason — and being
      // scoped, it never confirms that another tenant's session exists.
      const session = await this.ensureCashSession(id, this.db, tenantId);
      if (session.status !== 'closed')
        throw new BadRequestException('Kasa mora biti zatvorena pre usaglašavanja');
      // Reachable only if the row went from 'closed' to 'closed' while nothing
      // matched — i.e. never. Throwing beats returning undefined: this method
      // must not report success it cannot evidence.
      throw new ConflictException('Usaglašavanje kase nije uspelo');
    }

    return reconciled;
  }

  /**
   * Record a cash movement against a session.
   *
   * A movement landing on an already-CLOSED session is accepted, not rejected:
   * the realistic source is a late `sale` arriving from pos-web's offline sync
   * after the till was cashed up, and refusing it would fail a payment for
   * money that has actually changed hands, because of the drawer's bookkeeping
   * state. What must not happen is for that to be silent — the session's stored
   * closingCountMinor/expectedCashMinor/varianceMinor stop adding up the moment
   * it does. So the session is stamped `reconciliationStaleAt` instead (see the
   * column comment in the schema for the full rationale).
   *
   * The stamp is a conditional UPDATE on `reconciliationStaleAt IS NULL`, so
   * repeated late movements keep the FIRST "went stale at" instant rather than
   * walking it forward, and it shares a transaction with the insert so a
   * movement can never be written without its flag.
   */
  async createCashMovement(
    data: {
      cashSessionId: string;
      type: string;
      amountMinor: number;
      paymentId?: string;
      employeeId?: string;
      note?: string;
      tenantId: string;
      /**
       * Set only by closeCashSession for the `close_count` movement that IS the
       * close. That movement is written after the session has already been
       * claimed as `closed` (the claim has to come first so a loser of a
       * concurrent close never writes a movement), so without this it would see
       * a closed session and stamp every ordinary close as stale.
       */
      partOfClose?: boolean;
      /**
       * Optional client key (migration 0053), unique per tenant. The insert is the claim: a
       * repeat returns the ORIGINAL movement and writes nothing, so a retried or double-tapped
       * cash-out cannot pay twice. A repeat that disagrees on shift, type, amount or employee
       * is a different request and is refused (409), never answered with a lookalike.
       */
      idempotencyKey?: string;
    },
    db: any = this.db
  ) {
    const run = async (tx: any) => {
      const session = await this.ensureCashSession(data.cashSessionId, tx, data.tenantId);
      const row = {
        id: crypto.randomUUID(),
        cashSessionId: data.cashSessionId,
        type: data.type as any,
        amountMinor: data.amountMinor,
        paymentId: data.paymentId,
        employeeId: data.employeeId,
        note: data.note,
        createdAt: new Date(),
      };
      let movement: any;
      if (data.idempotencyKey) {
        const claimed = await tx
          .insert(schema.cashMovements)
          .values({ ...row, tenantId: data.tenantId, idempotencyKey: data.idempotencyKey })
          .onConflictDoNothing({
            target: [schema.cashMovements.tenantId, schema.cashMovements.idempotencyKey],
          })
          .returning();
        if (claimed.length === 0) {
          const [original] = await tx
            .select()
            .from(schema.cashMovements)
            .where(
              and(
                eq(schema.cashMovements.tenantId, data.tenantId),
                eq(schema.cashMovements.idempotencyKey, data.idempotencyKey)
              )
            )
            .limit(1);
          if (!original) throw new Error('cash movement idempotency conflict without a row');
          // A replay is the SAME request: same shift (which fixes the location), type, amount and
          // employee. Anything else is another request using a known key, and the original row
          // (possibly another shift's) must not be handed back for it.
          if (
            original.cashSessionId !== data.cashSessionId ||
            original.type !== data.type ||
            original.amountMinor !== data.amountMinor ||
            (original.employeeId ?? null) !== (data.employeeId ?? null)
          ) {
            throw new ConflictException({
              code: 'IDEMPOTENCY_KEY_REUSED',
              message:
                'Isti ključ je već upotrebljen za drugo kretanje kase (druga smena, tip, iznos ili zaposleni).',
            });
          }
          // A replay changes nothing, including the closed-session stale stamp below.
          return original;
        }
        movement = claimed[0];
      } else {
        [movement] = await tx.insert(schema.cashMovements).values(row).returning();
      }

      if (session.status !== 'open' && !data.partOfClose) {
        await tx
          .update(schema.cashSessions)
          .set({ reconciliationStaleAt: new Date(), updatedAt: new Date() })
          .where(
            and(
              eq(schema.cashSessions.id, data.cashSessionId),
              isNull(schema.cashSessions.reconciliationStaleAt)
            )
          );
      }

      return movement;
    };

    // closeCashSession and capturePayment already call this inside their own
    // transaction and pass it in; joining theirs keeps the whole operation one
    // unit. A standalone call opens its own so the insert and the stale stamp
    // still cannot come apart.
    return db === this.db ? this.db.transaction(run) : run(db);
  }

  async listCashMovements(
    cashSessionId: string,
    opts: { tenantId: string; page?: number; pageSize?: number }
  ) {
    await this.ensureCashSession(cashSessionId, this.db, opts.tenantId);
    const p = this.clampPage(opts.page);
    const size = this.clampPageSize(opts.pageSize);
    return this.db
      .select()
      .from(schema.cashMovements)
      .where(eq(schema.cashMovements.cashSessionId, cashSessionId))
      .orderBy(desc(schema.cashMovements.createdAt))
      .limit(size)
      .offset((p - 1) * size);
  }

  /**
   * Presek smene: gotovina i kartica odvojeno. Očekivana gotovina je ista
   * cifra koju koristi zatvaranje (`expectedCash`) — kartica nikad ne ulazi u
   * fioku, pa je ovde samo informativna.
   *
   * `cashSalesMinor` sabira `sale` kretanja, ALI bez onih čija je uplata
   * stornirana: storno piše `refund` kretanje, pa očekivana gotovina ostaje
   * tačna, dok bi zbir sirovih `sale` kretanja stornirani iznos i dalje
   * prikazivao kao prodaju.
   *
   * Kartica nema kretanja kase ni `cash_session_id`, pa se vezuje za smenu po
   * lokaciji i vremenu: naplaćene kartične uplate te lokacije između otvaranja
   * i zatvaranja (ili sada, dok je smena otvorena).
   */
  async getCashSessionSummary(
    id: string,
    tenantId: string
  ): Promise<{
    expectedCashMinor: number;
    cashSalesMinor: number;
    cardSalesMinor: number;
    cardPaymentCount: number;
  }> {
    const session = await this.ensureCashSession(id, this.db, tenantId);
    const expectedCashMinor = await this.expectedCash(id, session.openingFloatMinor);

    const [cash] = await this.db
      .select({
        total: sql<number>`coalesce(sum(${schema.cashMovements.amountMinor}), 0)`,
      })
      .from(schema.cashMovements)
      .leftJoin(schema.payments, eq(schema.cashMovements.paymentId, schema.payments.id))
      .where(
        and(
          eq(schema.cashMovements.cashSessionId, id),
          eq(schema.cashMovements.type, 'sale' as any),
          sql`(${schema.payments.id} IS NULL OR ${schema.payments.status} <> 'voided')`
        )
      );

    const [card] = await this.db
      .select({
        total: sql<number>`coalesce(sum(${schema.payments.amountMinor}), 0)`,
        n: count(),
      })
      .from(schema.payments)
      .where(
        and(
          eq(schema.payments.tenantId, tenantId),
          eq(schema.payments.locationId, session.locationId),
          eq(schema.payments.methodType, 'card' as any),
          eq(schema.payments.status, 'captured' as any),
          // `capturedAt` is stamped by this process's clock (capturePayment's
          // `now`), so the open-session upper bound comes from the same clock.
          gte(schema.payments.capturedAt, session.openedAt),
          lte(schema.payments.capturedAt, session.closedAt ?? new Date())
        )
      );

    return {
      expectedCashMinor,
      cashSalesMinor: Number(cash?.total ?? 0),
      cardSalesMinor: Number(card?.total ?? 0),
      cardPaymentCount: Number(card?.n ?? 0),
    };
  }

  async countCashMovements(cashSessionId: string, tenantId: string) {
    await this.ensureCashSession(cashSessionId, this.db, tenantId);
    const [row] = await this.db
      .select({ value: count() })
      .from(schema.cashMovements)
      .where(eq(schema.cashMovements.cashSessionId, cashSessionId));
    return Number(row?.value ?? 0);
  }

  private clampPage(page?: number): number {
    if (page === undefined || page === null) return 1;
    return Math.max(Math.trunc(page), 1);
  }

  private clampPageSize(pageSize?: number): number {
    if (pageSize === undefined || pageSize === null) return DEFAULT_PAGE_SIZE;
    return Math.min(Math.max(Math.trunc(pageSize), 1), MAX_PAGE_SIZE);
  }

  async applyDiscount(data: {
    tenantId: string;
    orderId?: string;
    orderItemId?: string;
    code?: string;
    name: string;
    percentBps?: number;
    amountMinor?: number;
    employeeId?: string;
    reason?: string;
  }) {
    if (!data.orderId && !data.orderItemId) {
      throw new BadRequestException('Popust mora biti vezan za narudžbu ili stavku');
    }
    if (
      data.amountMinor !== undefined &&
      (!Number.isInteger(data.amountMinor) || data.amountMinor < 0)
    ) {
      throw new BadRequestException('Fiksni popust mora biti nenegativan ceo broj');
    }
    if (
      data.percentBps !== undefined &&
      (!Number.isInteger(data.percentBps) || data.percentBps < 0 || data.percentBps > 10_000)
    ) {
      throw new BadRequestException('Procentualni popust mora biti između 0 i 10000 bps');
    }

    if (data.orderId) await this.ensureOrder(data.orderId, data.tenantId);

    // Discount insert + order total update must be atomic: a crash/failure
    // between the two would otherwise leave a `discounts` row recorded with
    // no corresponding effect on the order's totals (or vice versa).
    return this.db.transaction(async (tx: any) => {
      let appliedMinor = data.amountMinor ?? 0;
      if (data.orderId) {
        // Claim the open order before reading its balance (same pattern as
        // addItem). A read outside the lock let a discount racing the last
        // split share compute its cap from a stale balance and land on the
        // order that share had just closed — paid > total on a closed bill.
        const [order] = await tx
          .update(schema.orders)
          .set({ updatedAt: new Date() })
          .where(
            and(
              eq(schema.orders.id, data.orderId),
              eq(schema.orders.tenantId, data.tenantId),
              orderIsOpen()
            )
          )
          .returning();
        if (!order) {
          const [current] = await tx
            .select({ status: schema.orders.status })
            .from(schema.orders)
            .where(
              and(eq(schema.orders.id, data.orderId), eq(schema.orders.tenantId, data.tenantId))
            )
            .limit(1);
          throw new ConflictException(
            current?.status === 'closed'
              ? 'Račun je plaćen — popust nije moguć'
              : `Narudžba je ${current?.status ?? 'nepoznata'} — popust nije moguć`
          );
        }
        if (data.percentBps !== undefined) {
          appliedMinor = Math.round((order.subtotalMinor * data.percentBps) / 10_000);
        }
        appliedMinor = Math.min(appliedMinor, Math.max(0, order.totalMinor - order.paidMinor));
      }

      const [discount] = await tx
        .insert(schema.discounts)
        .values({
          id: crypto.randomUUID(),
          tenantId: data.tenantId,
          orderId: data.orderId,
          orderItemId: data.orderItemId,
          code: data.code,
          name: data.name,
          percentBps: data.percentBps,
          amountMinor: data.amountMinor,
          appliedMinor,
          employeeId: data.employeeId,
          reason: data.reason,
          createdAt: new Date(),
        })
        .returning();

      if (data.orderId && appliedMinor > 0) {
        await tx
          .update(schema.orders)
          .set({
            discountMinor: sql`${schema.orders.discountMinor} + ${appliedMinor}`,
            totalMinor: sql`GREATEST(${schema.orders.totalMinor} - ${appliedMinor}, 0)`,
            updatedAt: new Date(),
          })
          .where(
            and(eq(schema.orders.id, data.orderId), eq(schema.orders.tenantId, data.tenantId))
          );
        // A discount capped at the remaining balance ("comp the rest") makes
        // paid == total. No payment can close that order any more (each needs
        // amount > 0 and paid + amount <= total), so the discount closes it.
        // requirePayment false: a fully comped bill is a settled bill too.
        await closeOrderIfFullyPaid(tx, {
          orderId: data.orderId,
          tenantId: data.tenantId,
          inventory: this.inventory,
          requirePayment: false,
        });
      }

      return discount;
    });
  }

  // Unscoped until now: capturePayment and applyDiscount both take a
  // client-supplied orderId and used to hand it here with no tenant check at
  // all, so a caller could reference — and, via capturePayment, insert a
  // payment against — an order belonging to a different tenant. tenantId is
  // now required and part of the predicate itself, not a check bolted on
  // after the fact.
  private async ensureOrder(id: string, tenantId: string, db: any = this.db) {
    const [order] = await db
      .select()
      .from(schema.orders)
      .where(and(eq(schema.orders.id, id), eq(schema.orders.tenantId, tenantId)))
      .limit(1);
    if (!order) throw new NotFoundException('Narudžba nije pronađena');
    return order;
  }

  // Ensures a location reference points at a row owned by the given tenant.
  private async assertLocationBelongsToTenant(db: any, locationId: string, tenantId: string) {
    const location = await db.query.locations.findFirst({
      where: (fields: any, { and, eq }: any) =>
        and(eq(fields.id, locationId), eq(fields.tenantId, tenantId)),
    });
    if (!location) throw new BadRequestException('Location does not belong to this tenant');
  }

  /**
   * `tenantId`, kad je prosleđen, ograničava lookup na kase TOG tenanta —
   * isti IDOR-safety razlog kao `findPayment`'s tenantId param (sprečava
   * zaposlenog jednog tenanta da po pogađanom/poznatom ID-u čita ili menja
   * kasu drugog tenanta preko closeCashSession/reconcileCashSession/
   * createCashMovement/listCashMovements/countCashMovements).
   */
  private async ensureCashSession(id: string, db: any = this.db, tenantId: string) {
    const predicates = [eq(schema.cashSessions.id, id), eq(schema.cashSessions.tenantId, tenantId)];
    const [session] = await db
      .select()
      .from(schema.cashSessions)
      .where(and(...predicates))
      .limit(1);
    if (!session) throw new NotFoundException('Kasa nije pronađena');
    return session;
  }

  /**
   * Claims `amountMinor` against the order with ONE conditional UPDATE — the
   * UPDATE is the guard (see "Claim, don't check-then-write"). The old
   * read-then-increment let two terminals paying the same remainder both
   * succeed and could close the order twice (double stock deduction).
   *
   * With `enforceRemaining` the row must be open and have room for the amount;
   * zero rows means someone else paid first (or the order is closed/foreign).
   * Without it (offline sync), the payment is recorded even on a closed order.
   *
   * Closing is a second claim (closeOrderIfFullyPaid), so exactly one caller
   * frees the table and consumes stock, however many payments land at once.
   * A cancelled or voided order is never paid (enforced) nor re-closed (sync).
   */
  private async claimOrderPayment(
    tx: any,
    args: {
      orderId: string;
      tenantId: string;
      paymentId: string;
      amountMinor: number;
      tipMinor: number;
      enforceRemaining: boolean;
    }
  ) {
    const { orderId, tenantId, paymentId, amountMinor, tipMinor, enforceRemaining } = args;
    const predicates = [eq(schema.orders.id, orderId), eq(schema.orders.tenantId, tenantId)];
    if (enforceRemaining) {
      predicates.push(orderIsOpen());
      predicates.push(
        sql`${schema.orders.paidMinor} + ${amountMinor} <= ${schema.orders.totalMinor}`
      );
    }
    const [row] = await tx
      .update(schema.orders)
      .set({
        paidMinor: sql`${schema.orders.paidMinor} + ${amountMinor}`,
        tipMinor: sql`${schema.orders.tipMinor} + ${tipMinor}`,
        updatedAt: new Date(),
      })
      .where(and(...predicates))
      .returning();
    if (!row) {
      throw new ConflictException('Iznos premašuje preostali dug ili je narudžba zatvorena');
    }
    if (row.paidMinor > row.totalMinor) {
      // Only the sync path can get here (the enforced claim refuses it). The
      // money was really taken, so it is kept — but a log line is not a record:
      // the audit row is what reconciliation finds.
      this.logger.warn(
        `Order ${orderId} overpaid via sync: paid ${row.paidMinor} > total ${row.totalMinor}`
      );
      await tx.insert(schema.auditLogs).values({
        tenantId,
        actorType: 'system',
        action: 'order.overpaid',
        resourceType: 'order',
        resourceId: orderId,
        locationId: row.locationId,
        after: { paidMinor: row.paidMinor, totalMinor: row.totalMinor },
        metadata: { paymentId, amountMinor, overpaidMinor: row.paidMinor - row.totalMinor },
      });
    }
    if (row.paidMinor < row.totalMinor) return row;

    return (
      (await closeOrderIfFullyPaid(tx, { orderId, tenantId, inventory: this.inventory })) ?? row
    );
  }

  /**
   * Voids a captured payment on an order that is still open (split bill: undo
   * one share). One transaction: claim the payment, give the amount back to
   * the order, reverse the drawer, audit. From HTTP a closed order is refused —
   * its stock was consumed and its bill finalized, so it needs a real refund.
   *
   * `sync` is set only by the Site Gateway's `order.payment_voided.offline`.
   * The gateway voids only while ITS order is open, so it is authoritative —
   * but the outbox backs each message off independently, so after an outage
   * the later captures can land first and close the cloud order before the
   * void arrives. Refusing it then would leave a voided payment booked as
   * revenue forever. So on the sync path a closed order is allowed: paid/tip
   * are reversed, the drawer refund is written, the order STAYS closed (the
   * guest did settle the bill), and the audit row records that it happened.
   * `sync.expectedOrderId` pins the payment to the event's order.
   */
  async voidPayment(
    id: string,
    tenantId: string,
    input: {
      employeeId?: string;
      reason?: string;
      // deviceId: the AUTHENTICATED device (SyncDeviceAuthGuard), the audit actor.
      sync?: { deviceId: string; expectedOrderId: string };
    }
  ) {
    await this.db.transaction(async (tx: any) => {
      const [payment] = await tx
        .select()
        .from(schema.payments)
        .where(and(eq(schema.payments.id, id), eq(schema.payments.tenantId, tenantId)))
        .limit(1);
      if (!payment) throw new PaymentNotFoundError();
      if (input.sync && payment.orderId !== input.sync.expectedOrderId) {
        throw new PaymentOrderMismatchError();
      }
      if (payment.status === 'voided') return;

      const now = new Date();
      const [claimed] = await tx
        .update(schema.payments)
        .set({ status: 'voided', voidedAt: now, updatedAt: now })
        .where(
          and(
            eq(schema.payments.id, id),
            eq(schema.payments.tenantId, tenantId),
            eq(schema.payments.status, 'captured')
          )
        )
        .returning();
      if (!claimed) {
        // A concurrent void won between our read and this claim (a double tap
        // on "Storniraj"). That caller did the work; for this one the payment
        // is voided either way, so it is the same idempotent answer.
        const [current] = await tx
          .select()
          .from(schema.payments)
          .where(and(eq(schema.payments.id, id), eq(schema.payments.tenantId, tenantId)))
          .limit(1);
        if (current?.status === 'voided') return;
        throw new ConflictException('Plaćanje nije moguće stornirati');
      }

      const orderPredicates = [
        eq(schema.orders.id, payment.orderId),
        eq(schema.orders.tenantId, tenantId),
      ];
      if (!input.sync) orderPredicates.push(orderIsOpen());
      const [order] = await tx
        .update(schema.orders)
        .set({
          paidMinor: sql`${schema.orders.paidMinor} - ${payment.amountMinor}`,
          tipMinor: sql`${schema.orders.tipMinor} - ${payment.tipMinor}`,
          updatedAt: now,
        })
        .where(and(...orderPredicates))
        .returning();
      if (!order) {
        throw new ConflictException('Narudžba je zatvorena — storno uplate nije moguć');
      }
      const orderClosedAtVoid = order.status === 'closed';

      if (payment.methodType === 'cash' && payment.cashSessionId) {
        await this.createCashMovement(
          {
            cashSessionId: payment.cashSessionId,
            tenantId,
            type: 'refund',
            amountMinor: payment.amountMinor,
            paymentId: id,
            employeeId: input.employeeId,
            note: 'Storno uplate',
          },
          tx
        );
      }

      await tx.insert(schema.auditLogs).values({
        tenantId,
        // The sync path is the gateway acting on a void a waiter did offline:
        // the device is the actor, the employee (if sent) is metadata.
        actorType: input.sync ? 'device' : 'employee',
        actorId: input.sync ? input.sync.deviceId : (input.employeeId ?? null),
        action: 'payment.voided',
        resourceType: 'payment',
        resourceId: id,
        locationId: payment.locationId,
        before: { status: 'captured', amountMinor: payment.amountMinor },
        after: { status: 'voided' },
        metadata: {
          reason: input.reason ?? null,
          ...(input.sync ? { employeeId: input.employeeId ?? null, orderClosedAtVoid } : {}),
        },
      });
    });
    return this.findPayment(id, tenantId);
  }

  // Tipovi kretanja koji ODUZIMAJU gotovinu iz fioke (money leaves the drawer).
  private static readonly CASH_OUT_TYPES: ReadonlySet<string> = new Set(['refund', 'pay_out']);

  private async expectedCash(
    cashSessionId: string,
    openingFloatMinor: number,
    db: any = this.db
  ): Promise<number> {
    const rows = await db
      .select({
        type: schema.cashMovements.type,
        amountMinor: schema.cashMovements.amountMinor,
      })
      .from(schema.cashMovements)
      .where(eq(schema.cashMovements.cashSessionId, cashSessionId));

    // Početni float je već uključen kroz `openingFloatMinor`, pa se `open_float`
    // kretanje ne sabira ponovo. Pay-out i refund se oduzimaju.
    // `close_count` is the drawer COUNT written by closeCashSession, not money
    // moving in or out: adding it made a closed session's summary report
    // expected + counted (e.g. 39.850 instead of 20.000) while the variance
    // report, which stored the pre-close value, said 20.000.
    let expected = openingFloatMinor;
    for (const movement of rows) {
      if (movement.type === 'open_float' || movement.type === 'close_count') continue;
      const signed = PaymentService.CASH_OUT_TYPES.has(movement.type)
        ? -movement.amountMinor
        : movement.amountMinor;
      expected += signed;
    }
    return expected;
  }
}
