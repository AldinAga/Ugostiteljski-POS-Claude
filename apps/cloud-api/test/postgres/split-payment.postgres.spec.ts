import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, count, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import * as crypto from 'node:crypto';
import { Pool } from 'pg';
import {
  PaymentOrderMismatchError,
  PaymentService,
} from '../../src/modules/payments/payment.service';
import { AnalyticsService } from '../../src/modules/analytics/analytics.service';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { OrderService } from '../../src/modules/orders/order.service';
import { SyncService } from '../../src/modules/sync/sync.service';
import { RbacService } from '../../src/modules/auth/rbac.service';
import { EmployeeService } from '../../src/modules/auth/employee.service';
import { EmployeeAssertionService } from '../../src/modules/auth/employee-assertion.service';
import { Ed25519Service } from '../../src/common/crypto/ed25519.service';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Split bill on the real SQL: the claim UPDATE in PaymentService.capturePayment
 * is the only thing stopping an overpayment, and the harness-based unit spec
 * cannot evaluate `paid_minor + $1 <= total_minor`. These run the predicate
 * itself.
 */
describe('Split payment (PaymentService) on Postgres', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let payments: PaymentService;

  let ingestSpy: jest.SpyInstance;
  const realIngest = SyncService.prototype.ingestEvent;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    payments = new PaymentService(db);
    // A device bound to no location may only create orders. These specs are about void and
    // payment semantics, so a call without a device location gets the location of the event's
    // own order (as a till of that location would have); a fourth argument is passed through.
    ingestSpy = jest.spyOn(SyncService.prototype, 'ingestEvent').mockImplementation(async function (
      this: SyncService,
      ...args: any[]
    ) {
      if (args.length < 4) {
        const dto = args[2];
        const orderId = dto?.payload?.clientOrderId ?? dto?.aggregateId;
        const [order] = /^[0-9a-f-]{36}$/i.test(orderId ?? '')
          ? await db
              .select({ locationId: schema.orders.locationId })
              .from(schema.orders)
              .where(eq(schema.orders.id, orderId))
              .limit(1)
          : [];
        args[3] = order?.locationId ?? dto?.payload?.locationId ?? crypto.randomUUID();
      }
      return (realIngest as any).apply(this, args);
    });
  });

  afterAll(async () => {
    ingestSpy.mockRestore();
    await closePostgresTestDb();
  });

  async function seed() {
    const suffix = `split-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${suffix}`, slug: `tenant-${suffix}` })
      .returning();
    const [legalEntity] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [location] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: legalEntity.id,
        name: `Location ${suffix}`,
        code: `loc-${suffix}`,
      })
      .returning();
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        orderNumber: 1,
        businessDate: '2026-09-30',
        totalMinor: 10000,
      })
      .returning();
    const [cashSession] = await db
      .insert(schema.cashSessions)
      .values({ tenantId: tenant.id, locationId: location.id, openingFloatMinor: 0 })
      .returning();
    return {
      tenantId: tenant.id as string,
      locationId: location.id as string,
      orderId: order.id as string,
      cashSessionId: cashSession.id as string,
    };
  }

  async function readOrder(orderId: string) {
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
    return o;
  }

  async function countPayments(orderId: string) {
    const [r] = await db
      .select({ n: count() })
      .from(schema.payments)
      .where(eq(schema.payments.orderId, orderId));
    return Number(r.n);
  }

  it('two partial payments close the order exactly once', async () => {
    const { tenantId, locationId, orderId, cashSessionId } = await seed();
    await payments.capturePayment({
      tenantId,
      locationId,
      orderId,
      amountMinor: 6000,
      methodType: 'cash',
      cashSessionId,
    });
    expect(await readOrder(orderId)).toMatchObject({ paidMinor: 6000, status: 'draft' });
    await payments.capturePayment({
      tenantId,
      locationId,
      orderId,
      amountMinor: 4000,
      methodType: 'card',
    });
    const o = await readOrder(orderId);
    expect(o).toMatchObject({ paidMinor: 10000, status: 'closed' });
    expect(o.closedAt).toBeTruthy();
    // R1: the cash share with a cash session wrote exactly one sale movement.
    const moves = await db
      .select()
      .from(schema.cashMovements)
      .where(eq(schema.cashMovements.cashSessionId, cashSessionId));
    expect(moves.map((m: any) => [m.type, m.amountMinor])).toEqual([['sale', 6000]]);
  });

  it('rejects overpayment and writes no payment row', async () => {
    const { tenantId, locationId, orderId } = await seed();
    await payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 6000 });
    await expect(
      payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 4001 })
    ).rejects.toBeInstanceOf(ConflictException);
    expect(await countPayments(orderId)).toBe(1);
    expect(await readOrder(orderId)).toMatchObject({ paidMinor: 6000, status: 'draft' });
  });

  it('rejects any payment on a closed order', async () => {
    const { tenantId, locationId, orderId } = await seed();
    await payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 10000 });
    await expect(
      payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 1 })
    ).rejects.toBeInstanceOf(ConflictException);
    expect(await countPayments(orderId)).toBe(1);
  });

  it('sync path (enforceRemaining false) records an overpayment instead of losing it', async () => {
    const { tenantId, locationId, orderId } = await seed();
    await payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 10000 });
    await payments.capturePayment({
      tenantId,
      locationId,
      orderId,
      amountMinor: 500,
      enforceRemaining: false,
    });
    expect(await readOrder(orderId)).toMatchObject({ paidMinor: 10500, status: 'closed' });
    expect(await countPayments(orderId)).toBe(2);
  });

  it('voidPayment reverses paid and cash, audits, is idempotent', async () => {
    const { tenantId, locationId, orderId, cashSessionId } = await seed();
    const p = await payments.capturePayment({
      tenantId,
      locationId,
      orderId,
      amountMinor: 3000,
      methodType: 'cash',
      cashSessionId,
    });
    const voided = await payments.voidPayment(p.id, tenantId, { reason: 'Greška' });
    expect(voided.status).toBe('voided');
    await payments.voidPayment(p.id, tenantId, {});

    expect(await readOrder(orderId)).toMatchObject({ paidMinor: 0, status: 'draft' });
    const moves = await db
      .select()
      .from(schema.cashMovements)
      .where(eq(schema.cashMovements.cashSessionId, cashSessionId));
    expect(moves.map((m: any) => [m.type, m.amountMinor]).sort()).toEqual([
      ['refund', 3000],
      ['sale', 3000],
    ]);
    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(
        and(eq(schema.auditLogs.resourceId, p.id), eq(schema.auditLogs.action, 'payment.voided'))
      );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ tenantId, metadata: { reason: 'Greška' } });
  });

  it('voidPayment after close rolls back', async () => {
    const { tenantId, locationId, orderId } = await seed();
    const p = await payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 10000 });
    await expect(payments.voidPayment(p.id, tenantId, {})).rejects.toBeInstanceOf(
      ConflictException
    );
    const [row] = await db.select().from(schema.payments).where(eq(schema.payments.id, p.id));
    expect(row.status).toBe('captured');
    expect(await readOrder(orderId)).toMatchObject({ paidMinor: 10000, status: 'closed' });
  });

  it('voidPayment of another tenant is NotFound', async () => {
    const a = await seed();
    const b = await seed();
    const p = await payments.capturePayment({
      tenantId: a.tenantId,
      locationId: a.locationId,
      orderId: a.orderId,
      amountMinor: 3000,
    });
    await expect(payments.voidPayment(p.id, b.tenantId, {})).rejects.toBeInstanceOf(
      NotFoundException
    );
    const [row] = await db.select().from(schema.payments).where(eq(schema.payments.id, p.id));
    expect(row.status).toBe('captured');
    expect(await readOrder(a.orderId)).toMatchObject({ paidMinor: 3000 });
  });

  describe('capture overpayment race', () => {
    beforeAll(() => requireRealConcurrency());

    it('two terminals paying the last 4000 → one wins', async () => {
      const { tenantId, locationId, orderId } = await seed();
      await payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 6000 });
      const r = await Promise.allSettled(
        [4000, 4000].map((a) =>
          payments.capturePayment({ tenantId, locationId, orderId, amountMinor: a })
        )
      );
      expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      expect(await readOrder(orderId)).toMatchObject({ paidMinor: 10000, status: 'closed' });
      expect(await countPayments(orderId)).toBe(2);
    });

    // The case above is also stopped by `status <> 'closed'` (the winner closes
    // the order). Here neither share closes it alone, so only the balance
    // predicate can refuse the second one.
    it('two terminals each paying 3000 of the last 4000 → one wins, no overpayment', async () => {
      const { tenantId, locationId, orderId } = await seed();
      await payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 6000 });
      const r = await Promise.allSettled(
        [3000, 3000].map((a) =>
          payments.capturePayment({ tenantId, locationId, orderId, amountMinor: a })
        )
      );
      expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      expect(await readOrder(orderId)).toMatchObject({ paidMinor: 9000, status: 'draft' });
      expect(await countPayments(orderId)).toBe(2);
    });
  });

  // ---------------------------------------------------------------------------
  // Fix round 1 (task-3-review.md)
  // ---------------------------------------------------------------------------

  /** Seed + a real 10000 line item (so recalculateTotals keeps the total) and an occupied table. */
  async function seedWithItemAndTable() {
    const s = await seed();
    const [area] = await db
      .insert(schema.areas)
      .values({ locationId: s.locationId, name: 'Sala', code: `sala-${crypto.randomUUID()}` })
      .returning();
    const [table] = await db
      .insert(schema.tables)
      .values({ areaId: area.id, number: 1, status: 'occupied' })
      .returning();
    await db
      .update(schema.orders)
      .set({ tableId: table.id, subtotalMinor: 10000 })
      .where(eq(schema.orders.id, s.orderId));
    const [item] = await db
      .insert(schema.orderItems)
      .values({
        orderId: s.orderId,
        productName: 'Ručak',
        quantity: 1,
        unitPriceMinor: 6000,
        lineTotalMinor: 6000,
      })
      .returning();
    const [item2] = await db
      .insert(schema.orderItems)
      .values({
        orderId: s.orderId,
        productName: 'Vino',
        quantity: 1,
        unitPriceMinor: 4000,
        lineTotalMinor: 4000,
      })
      .returning();
    return { ...s, tableId: table.id as string, itemIds: [item.id as string, item2.id as string] };
  }

  async function readTable(id: string) {
    const [t] = await db.select().from(schema.tables).where(eq(schema.tables.id, id));
    return t;
  }

  async function auditRows(resourceId: string, action: string) {
    return db
      .select()
      .from(schema.auditLogs)
      .where(and(eq(schema.auditLogs.resourceId, resourceId), eq(schema.auditLogs.action, action)));
  }

  function syncEvent(tenantId: string, orderId: string, eventType: string, payload: object) {
    return {
      eventId: crypto.randomUUID(),
      tenantId,
      gatewayId: 'gw-test',
      aggregateType: 'order',
      aggregateId: orderId,
      eventType,
      occurredAt: new Date().toISOString(),
      payload: { clientOrderId: orderId, ...payload },
    } as any;
  }

  /**
   * An employee of `tenantId` whose (non-system) role grants exactly `perms`. Offline voids are
   * re-checked against the named employee's permissions on sync, through the real RbacService
   * query here -- the unit spec's fake cannot show the tenant scoping of the role join.
   */
  async function seedEmployee(tenantId: string, perms: string[]): Promise<string> {
    const [employee] = await db
      .insert(schema.employees)
      .values({ tenantId, firstName: 'Test', lastName: perms.join('+') || 'none' })
      .returning();
    const [role] = await db
      .insert(schema.roles)
      .values({
        tenantId,
        name: `role-${crypto.randomUUID()}`,
        permissions: Object.fromEntries(perms.map((p) => [p, true])),
      })
      .returning();
    await db.insert(schema.employeeRoles).values({ employeeId: employee.id, roleId: role.id });
    return employee.id as string;
  }

  /**
   * The real EmployeeAssertionService (real RBAC + active-employee queries) with a test signing
   * key. Offline void events carry the assertion the gateway verified; SyncService verifies it.
   */
  const PG_SIGNING_KEY = crypto
    .generateKeyPairSync('ed25519')
    .privateKey.export({ type: 'pkcs8', format: 'der' })
    .toString('base64');
  function assertionService() {
    return new EmployeeAssertionService(
      new RbacService(db),
      new EmployeeService(
        db,
        undefined as any,
        'postgres-tier-pin-lookup-key-not-a-secret-0123456789'
      ),
      {
        get: (k: string) =>
          k === 'employeeAssertion.privateKey'
            ? PG_SIGNING_KEY
            : k === 'employeeAssertion.keyId'
              ? 'pg'
              : undefined,
      } as any,
      new Ed25519Service()
    );
  }
  /** Seeds an employee holding `perms` and returns the void-event fields the gateway writes. */
  async function signedEmployee(tenantId: string, perms: string[]) {
    const employeeId = await seedEmployee(tenantId, perms);
    const { assertion } = await assertionService().issue(tenantId, employeeId);
    return { employeeId, employeeAssertion: assertion };
  }

  describe('offline voids verify the signed employee assertion on sync (real queries)', () => {
    async function voidSetup() {
      const { tenantId, locationId, orderId, cashSessionId } = await seed();
      const sync = new SyncService(
        db,
        new OrderService(db),
        payments,
        assertionService(),
        {} as any
      );
      const deviceId = crypto.randomUUID();
      const paymentId = crypto.randomUUID();
      await sync.ingestEvent(
        tenantId,
        deviceId,
        syncEvent(tenantId, orderId, 'order.payment_recorded.offline', {
          clientPaymentId: paymentId,
          locationId,
          amountMinor: 3000,
          methodType: 'cash',
          cashSessionId,
        })
      );
      const voidBy = (actor: { employeeId: string; employeeAssertion: string }) =>
        syncEvent(tenantId, orderId, 'order.payment_voided.offline', {
          clientPaymentId: paymentId,
          ...actor,
          reason: 'Greška',
        });
      return { tenantId, sync, deviceId, paymentId, voidBy };
    }

    async function paymentStatus(id: string) {
      const [p] = await db.select().from(schema.payments).where(eq(schema.payments.id, id));
      return p.status;
    }

    it('applies a void whose assertion holds payments.void in this tenant', async () => {
      const { tenantId, sync, deviceId, paymentId, voidBy } = await voidSetup();
      const manager = await signedEmployee(tenantId, ['payments.void']);

      const res = await sync.ingestEvent(tenantId, deviceId, voidBy(manager));

      expect(res.status).toBe('accepted');
      expect(await paymentStatus(paymentId)).toBe('voided');
    });

    it('refuses 422 and audits a void by an employee without payments.void; payment stays captured', async () => {
      const { tenantId, sync, deviceId, paymentId, voidBy } = await voidSetup();
      const waiter = await signedEmployee(tenantId, ['orders.create', 'orders.cancel_sent_item']);
      const event = voidBy(waiter);

      await expect(sync.ingestEvent(tenantId, deviceId, event)).rejects.toBeInstanceOf(
        UnprocessableEntityException
      );

      expect(await paymentStatus(paymentId)).toBe('captured');
      const audits = await auditRows(event.eventId, 'sync.event_rejected');
      expect(audits).toHaveLength(1);
      expect(audits[0].metadata).toMatchObject({ reason: 'employee_not_permitted' });
      // The bearer assertion is not persisted in the audit trail.
      expect(JSON.stringify(audits[0].metadata)).not.toContain(waiter.employeeAssertion);
    });

    it('refuses a payments.void holder of ANOTHER tenant', async () => {
      const { tenantId, sync, deviceId, paymentId, voidBy } = await voidSetup();
      const other = await seed();
      const foreignManager = await signedEmployee(other.tenantId, ['payments.void']);

      await expect(
        sync.ingestEvent(tenantId, deviceId, voidBy(foreignManager))
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(await paymentStatus(paymentId)).toBe('captured');
    });

    // Review I1: deactivation only flips employees.is_active; the assertion stays signed.
    it('refuses a void by an employee deactivated after the assertion was issued', async () => {
      const { tenantId, sync, deviceId, paymentId, voidBy } = await voidSetup();
      const manager = await signedEmployee(tenantId, ['payments.void']);
      await db
        .update(schema.employees)
        .set({ isActive: false })
        .where(eq(schema.employees.id, manager.employeeId));
      const event = voidBy(manager);

      await expect(sync.ingestEvent(tenantId, deviceId, event)).rejects.toBeInstanceOf(
        UnprocessableEntityException
      );
      expect(await paymentStatus(paymentId)).toBe('captured');
      const audits = await auditRows(event.eventId, 'sync.event_rejected');
      expect(audits[0].metadata).toMatchObject({ reason: 'employee_inactive' });
    });

    it('a deactivated employee cannot mint an assertion at all', async () => {
      const { tenantId } = await seed();
      const fired = await seedEmployee(tenantId, ['payments.void']);
      await db
        .update(schema.employees)
        .set({ isActive: false })
        .where(eq(schema.employees.id, fired));

      await expect(assertionService().issue(tenantId, fired)).rejects.toBeInstanceOf(
        ForbiddenException
      );
    });

    it('nor can an employee of a suspended tenant', async () => {
      const { tenantId } = await seed();
      const manager = await seedEmployee(tenantId, ['payments.void']);
      await db
        .update(schema.tenants)
        .set({ status: 'suspended' })
        .where(eq(schema.tenants.id, tenantId));

      await expect(assertionService().issue(tenantId, manager)).rejects.toBeInstanceOf(
        ForbiddenException
      );
    });
  });

  /**
   * Ruling: a sent item needs orders.cancel_sent_item; a pending one does not. The service
   * enforces it in the claiming UPDATE itself (allowSent), so a line sent between the
   * controller's permission lookup and the write cannot slip through.
   */
  describe('OrderService.voidItem allowSent (sent vs pending)', () => {
    async function itemStatus(id: string) {
      const [i] = await db.select().from(schema.orderItems).where(eq(schema.orderItems.id, id));
      return i.status;
    }

    it('refuses a SENT item without allowSent and leaves it sent', async () => {
      const s = await seedWithItemAndTable();
      await db
        .update(schema.orderItems)
        .set({ status: 'sent' })
        .where(eq(schema.orderItems.id, s.itemIds[1]));

      await expect(
        new OrderService(db).voidItem(s.orderId, s.itemIds[1], {
          tenantId: s.tenantId,
          allowSent: false,
        })
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(await itemStatus(s.itemIds[1])).toBe('sent');
    });

    // Review C1: the kitchen moves lines on past 'sent'. A deny-list of 'sent' alone let a waiter
    // void a dish being cooked or already served; the claim allow-lists 'pending'.
    it.each(['preparing', 'ready', 'served'] as const)(
      'refuses a %s item without allowSent and leaves it untouched',
      async (status) => {
        const s = await seedWithItemAndTable();
        await db
          .update(schema.orderItems)
          .set({ status })
          .where(eq(schema.orderItems.id, s.itemIds[1]));

        await expect(
          new OrderService(db).voidItem(s.orderId, s.itemIds[1], {
            tenantId: s.tenantId,
            allowSent: false,
          })
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(await itemStatus(s.itemIds[1])).toBe(status);
      }
    );

    it('voids a SENT item with allowSent', async () => {
      const s = await seedWithItemAndTable();
      await db
        .update(schema.orderItems)
        .set({ status: 'sent' })
        .where(eq(schema.orderItems.id, s.itemIds[1]));

      await new OrderService(db).voidItem(s.orderId, s.itemIds[1], {
        tenantId: s.tenantId,
        allowSent: true,
      });
      expect(await itemStatus(s.itemIds[1])).toBe('voided');
    });

    it('voids a PENDING item without allowSent (orders.add_item suffices)', async () => {
      const s = await seedWithItemAndTable();

      await new OrderService(db).voidItem(s.orderId, s.itemIds[1], {
        tenantId: s.tenantId,
        allowSent: false,
      });
      expect(await itemStatus(s.itemIds[1])).toBe('voided');
    });
  });

  describe('C1: a synced void that arrives after the cloud closed the order', () => {
    it('out of order through SyncService: captures close the order, then the void reverses it and the order stays closed', async () => {
      const { tenantId, locationId, orderId, cashSessionId } = await seed();
      const sync = new SyncService(
        db,
        new OrderService(db),
        payments,
        assertionService(),
        {} as any
      );
      const manager = await signedEmployee(tenantId, ['payments.void']);
      // The authenticated device (SyncDeviceAuthGuard); the envelope's gatewayId is 'gw-test'.
      const deviceId = crypto.randomUUID();
      const [a, b, c] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
      const pay = (id: string, amountMinor: number, methodType: string) =>
        sync.ingestEvent(
          tenantId,
          deviceId,
          syncEvent(tenantId, orderId, 'order.payment_recorded.offline', {
            clientPaymentId: id,
            locationId,
            amountMinor,
            methodType,
            cashSessionId: methodType === 'cash' ? cashSessionId : null,
          })
        );
      // Gateway order: A 3000 (cash), void A, B 3000, C 7000 -> closed locally at 10000.
      // The void backs off longer and lands last.
      await pay(a, 3000, 'cash');
      await pay(b, 3000, 'card');
      await pay(c, 7000, 'card');
      expect(await readOrder(orderId)).toMatchObject({ paidMinor: 13000, status: 'closed' });
      expect(await auditRows(orderId, 'order.overpaid')).toHaveLength(1);

      const res = await sync.ingestEvent(
        tenantId,
        deviceId,
        syncEvent(tenantId, orderId, 'order.payment_voided.offline', {
          clientPaymentId: a,
          ...manager,
          reason: 'Greška',
        })
      );
      expect(res.status).toBe('accepted');

      expect(await readOrder(orderId)).toMatchObject({ paidMinor: 10000, status: 'closed' });
      const [pa] = await db.select().from(schema.payments).where(eq(schema.payments.id, a));
      expect(pa.status).toBe('voided');
      const moves = await db
        .select()
        .from(schema.cashMovements)
        .where(eq(schema.cashMovements.cashSessionId, cashSessionId));
      expect(moves.map((m: any) => [m.type, m.amountMinor]).sort()).toEqual([
        ['refund', 3000],
        ['sale', 3000],
      ]);
      const audits = await auditRows(a, 'payment.voided');
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        actorType: 'device',
        actorId: deviceId, // N1: the authenticated device, not the envelope's 'gw-test'
        metadata: { reason: 'Greška', orderClosedAtVoid: true },
      });
    });

    it('the HTTP path still refuses to void on a closed order', async () => {
      const { tenantId, locationId, orderId } = await seed();
      const p = await payments.capturePayment({
        tenantId,
        locationId,
        orderId,
        amountMinor: 10000,
      });
      await expect(payments.voidPayment(p.id, tenantId, {})).rejects.toBeInstanceOf(
        ConflictException
      );
    });

    it('a synced void naming a payment of another order is refused and the payment untouched', async () => {
      const a = await seed();
      const other = await seed();
      const p = await payments.capturePayment({
        tenantId: a.tenantId,
        locationId: a.locationId,
        orderId: a.orderId,
        amountMinor: 1000,
      });
      await expect(
        payments.voidPayment(p.id, a.tenantId, {
          sync: { deviceId: 'gw', expectedOrderId: other.orderId },
        })
      ).rejects.toBeInstanceOf(PaymentOrderMismatchError);
      const [row] = await db.select().from(schema.payments).where(eq(schema.payments.id, p.id));
      expect(row.status).toBe('captured');
    });
  });

  describe('M5: concurrent double void', () => {
    beforeAll(() => requireRealConcurrency());

    it('both callers get the voided payment; the reversal happens once', async () => {
      const { tenantId, locationId, orderId } = await seed();
      const p = await payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 3000 });
      const r = await Promise.allSettled([
        payments.voidPayment(p.id, tenantId, {}),
        payments.voidPayment(p.id, tenantId, {}),
      ]);
      expect(r.map((x) => x.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(await readOrder(orderId)).toMatchObject({ paidMinor: 0 });
      expect(await auditRows(p.id, 'payment.voided')).toHaveLength(1);
    });
  });

  describe('I3: cancelled and voided orders', () => {
    it('a full payment on a cancelled order is refused and writes no payment', async () => {
      const { tenantId, locationId, orderId } = await seed();
      await db
        .update(schema.orders)
        .set({ status: 'cancelled' })
        .where(eq(schema.orders.id, orderId));
      await expect(
        payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 10000 })
      ).rejects.toBeInstanceOf(ConflictException);
      expect(await countPayments(orderId)).toBe(0);
      expect(await readOrder(orderId)).toMatchObject({ status: 'cancelled' });
    });

    it('a late synced payment on a voided order is recorded but never re-closes it', async () => {
      const { tenantId, locationId, orderId } = await seed();
      await db.update(schema.orders).set({ status: 'voided' }).where(eq(schema.orders.id, orderId));
      await payments.capturePayment({
        tenantId,
        locationId,
        orderId,
        amountMinor: 10000,
        enforceRemaining: false,
      });
      expect(await readOrder(orderId)).toMatchObject({ status: 'voided', paidMinor: 10000 });
    });
  });

  describe('I2: a discount or item void that makes the order fully paid closes it', () => {
    it('pay 6000 of 10000, discount 4000 -> closed, table freed, stock consumed once', async () => {
      const s = await seedWithItemAndTable();
      const inventory = { consumeForOrder: jest.fn().mockResolvedValue(undefined) };
      const svc = new PaymentService(db, undefined, inventory as any);
      await svc.capturePayment({ ...s, amountMinor: 6000 });
      await svc.applyDiscount({
        tenantId: s.tenantId,
        orderId: s.orderId,
        name: 'Kuća časti',
        amountMinor: 4000,
      });
      expect(await readOrder(s.orderId)).toMatchObject({
        status: 'closed',
        paidMinor: 6000,
        totalMinor: 6000,
      });
      expect((await readTable(s.tableId)).status).toBe('available');
      expect(inventory.consumeForOrder).toHaveBeenCalledTimes(1);
    });

    it('pay 6000 of 10000, void the 4000 item -> closed, table freed, stock consumed once', async () => {
      const s = await seedWithItemAndTable();
      const inventory = { consumeForOrder: jest.fn().mockResolvedValue(undefined) };
      const orders = new OrderService(db, undefined, inventory as any);
      await payments.capturePayment({ ...s, amountMinor: 6000 });
      await orders.voidItem(s.orderId, s.itemIds[1], {
        tenantId: s.tenantId,
        reason: 'Vraćeno',
        allowSent: true,
      });
      expect(await readOrder(s.orderId)).toMatchObject({
        status: 'closed',
        paidMinor: 6000,
        totalMinor: 6000,
      });
      expect((await readTable(s.tableId)).status).toBe('available');
      expect(inventory.consumeForOrder).toHaveBeenCalledTimes(1);
    });

    it('voiding every item of an unpaid order does not close it', async () => {
      const s = await seedWithItemAndTable();
      const orders = new OrderService(db);
      await orders.voidItem(s.orderId, s.itemIds[0], { tenantId: s.tenantId, allowSent: true });
      await orders.voidItem(s.orderId, s.itemIds[1], { tenantId: s.tenantId, allowSent: true });
      expect(await readOrder(s.orderId)).toMatchObject({ status: 'draft', totalMinor: 0 });
    });
  });

  describe('I1: add-item vs the closing payment', () => {
    beforeAll(() => requireRealConcurrency());

    it('never leaves a closed order with total > paid, whichever wins', async () => {
      for (let i = 0; i < 6; i++) {
        const s = await seedWithItemAndTable();
        const orders = new OrderService(db);
        await payments.capturePayment({ ...s, amountMinor: 6000 });
        const [add, pay] = await Promise.allSettled([
          orders.addItem(
            s.orderId,
            { productName: 'Desert', quantity: 1, unitPriceMinor: 500 },
            { tenantId: s.tenantId, priceSource: 'caller' }
          ),
          payments.capturePayment({ ...s, amountMinor: 4000 }),
        ]);
        const o = await readOrder(s.orderId);
        if (o.status === 'closed') {
          // Payment first: the item must have been refused with 409.
          expect(add.status).toBe('rejected');
          expect((add as PromiseRejectedResult).reason).toBeInstanceOf(ConflictException);
          expect(o).toMatchObject({ paidMinor: 10000, totalMinor: 10000 });
        } else {
          // Item first: the payment still lands, the order stays open with the new total.
          expect(add.status).toBe('fulfilled');
          expect(pay.status).toBe('fulfilled');
          expect(o).toMatchObject({ paidMinor: 10000, totalMinor: 10500 });
        }
      }
    });

    // The race above is decided by timing, and add-item's claim is its first
    // write, so it tends to win. This pins the dangerous interleaving: add-item
    // starts while the closing payment holds the row (uncommitted), then the
    // payment commits. Before the claim, add-item's read saw 'draft' and its
    // totals UPDATE landed on the closed row after the lock was released.
    it('add-item that starts while the closing payment is uncommitted is refused once it commits', async () => {
      const s = await seedWithItemAndTable();
      const orders = new OrderService(db);
      await payments.capturePayment({ ...s, amountMinor: 6000 });
      const pool = new Pool({ connectionString: process.env.DATABASE_URL });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `UPDATE orders SET paid_minor = paid_minor + 4000, status = 'closed', closed_at = now()
            WHERE id = $1`,
          [s.orderId]
        );
        const adding = orders.addItem(
          s.orderId,
          { productName: 'Desert', quantity: 1, unitPriceMinor: 500 },
          { tenantId: s.tenantId, priceSource: 'caller' }
        );
        adding.catch(() => undefined); // observed below, after the commit
        await new Promise((r) => setTimeout(r, 300)); // let add-item reach the row lock
        await client.query('COMMIT');
        await expect(adding).rejects.toBeInstanceOf(ConflictException);
      } finally {
        client.release();
        await pool.end();
      }
      expect(await readOrder(s.orderId)).toMatchObject({
        status: 'closed',
        paidMinor: 10000,
        totalMinor: 10000,
      });
      const items = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.orderId, s.orderId));
      expect(items.map((i: any) => i.productName).sort()).toEqual(['Ručak', 'Vino']);
    });

    it('recalculateTotals keeps a concurrent payment tip (tip is not written back from a stale read)', async () => {
      const s = await seedWithItemAndTable();
      const orders = new OrderService(db);
      await payments.capturePayment({ ...s, amountMinor: 1000, tipMinor: 300 });
      await orders.addItem(
        s.orderId,
        { productName: 'Desert', quantity: 1, unitPriceMinor: 500 },
        { tenantId: s.tenantId, priceSource: 'caller' }
      );
      expect(await readOrder(s.orderId)).toMatchObject({ tipMinor: 300, totalMinor: 10800 });
    });
  });

  // ---------------------------------------------------------------------------
  // Re-review N3: item void / quantity / discount claim the order row first
  // ---------------------------------------------------------------------------

  describe('N3: item changes and discounts vs the closing payment', () => {
    it('a discount on a closed order is refused (409) and changes nothing', async () => {
      const s = await seedWithItemAndTable();
      await payments.capturePayment({ ...s, amountMinor: 10000 });
      await expect(
        payments.applyDiscount({
          tenantId: s.tenantId,
          orderId: s.orderId,
          name: 'Kasno',
          amountMinor: 1000,
        })
      ).rejects.toBeInstanceOf(ConflictException);
      expect(await readOrder(s.orderId)).toMatchObject({
        status: 'closed',
        totalMinor: 10000,
        discountMinor: 0,
      });
      const [d] = await db
        .select({ n: count() })
        .from(schema.discounts)
        .where(eq(schema.discounts.orderId, s.orderId));
      expect(Number(d.n)).toBe(0);
    });

    it('a quantity change on a closed order is refused and changes nothing', async () => {
      const s = await seedWithItemAndTable();
      const orders = new OrderService(db);
      await payments.capturePayment({ ...s, amountMinor: 10000 });
      await expect(
        orders.updateItemQuantity(s.orderId, s.itemIds[1], 3, {
          tenantId: s.tenantId,
          allowReduceSent: false,
        })
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(await readOrder(s.orderId)).toMatchObject({ status: 'closed', totalMinor: 10000 });
    });

    describe('deterministic interleaving (real server)', () => {
      beforeAll(() => requireRealConcurrency());

      // Same shape as the add-item test above: the item void starts while the
      // closing payment holds the order row uncommitted. Before the claim, the
      // void's status read saw 'draft', and its totals UPDATE waited for the lock
      // and then lowered the total of the order the payment had just closed.
      it('an item void that starts while the closing payment is uncommitted is refused once it commits', async () => {
        const s = await seedWithItemAndTable();
        const orders = new OrderService(db);
        await payments.capturePayment({ ...s, amountMinor: 6000 });
        const pool = new Pool({ connectionString: process.env.DATABASE_URL });
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(
            `UPDATE orders SET paid_minor = paid_minor + 4000, status = 'closed', closed_at = now()
              WHERE id = $1`,
            [s.orderId]
          );
          const voiding = orders.voidItem(s.orderId, s.itemIds[1], {
            tenantId: s.tenantId,
            reason: 'Vraćeno',
            allowSent: true,
          });
          voiding.catch(() => undefined); // observed below, after the commit
          await new Promise((r) => setTimeout(r, 300)); // let the void reach the row lock
          await client.query('COMMIT');
          await expect(voiding).rejects.toBeInstanceOf(BadRequestException);
        } finally {
          client.release();
          await pool.end();
        }
        expect(await readOrder(s.orderId)).toMatchObject({
          status: 'closed',
          paidMinor: 10000,
          totalMinor: 10000,
        });
        const [item] = await db
          .select()
          .from(schema.orderItems)
          .where(eq(schema.orderItems.id, s.itemIds[1]));
        expect(item.status).not.toBe('voided');
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Final review C1 + I2: an item removed on the POS, synced from the gateway
  // ---------------------------------------------------------------------------

  describe('C1/I2: order.item_voided.offline and stock for voided items', () => {
    /**
     * seedWithItemAndTable plus real stock plumbing: both items point at a
     * product with its own one-ingredient recipe, and the location has an active
     * warehouse. consumeForOrder is the real one, so the movements written are
     * exactly what closing the order deducts.
     */
    async function seedWithRecipes() {
      const s = await seedWithItemAndTable();
      const suffix = crypto.randomUUID();
      const [uom] = await db
        .insert(schema.unitsOfMeasure)
        .values({
          tenantId: s.tenantId,
          code: `kom-${suffix}`,
          name: 'Komad',
          abbreviation: 'kom',
          type: 'count',
        })
        .returning();
      const stock: string[] = [];
      for (const [i, name] of ['Ručak', 'Vino'].entries()) {
        const [product] = await db
          .insert(schema.products)
          .values({ tenantId: s.tenantId, name, sku: `${name}-${suffix}`, basePriceMinor: 1 })
          .returning();
        const [ingredient] = await db
          .insert(schema.inventoryProducts)
          .values({
            tenantId: s.tenantId,
            unitOfMeasureId: uom.id,
            name: `Sastojak ${name}`,
            sku: `sast-${name}-${suffix}`,
            defaultCostMinor: 100,
          })
          .returning();
        await db.insert(schema.productIngredients).values({
          tenantId: s.tenantId,
          productId: product.id,
          inventoryProductId: ingredient.id,
          quantityPerUnit: '1.000000',
          unitOfMeasureId: uom.id,
        });
        await db
          .update(schema.orderItems)
          .set({ productId: product.id })
          .where(eq(schema.orderItems.id, s.itemIds[i]));
        stock.push(ingredient.id as string);
      }
      await db.insert(schema.warehouses).values({
        tenantId: s.tenantId,
        locationId: s.locationId,
        name: 'Magacin',
        code: `w-${suffix}`,
      });
      return { ...s, mealIngredientId: stock[0], wineIngredientId: stock[1] };
    }

    async function saleMovements(orderId: string) {
      return db
        .select()
        .from(schema.inventoryMovements)
        .where(
          and(
            eq(schema.inventoryMovements.referenceType, 'order'),
            eq(schema.inventoryMovements.referenceId, orderId)
          )
        );
    }

    it('I2: an item void that closes the order deducts stock for the remaining item only', async () => {
      const s = await seedWithRecipes();
      const inventory = new InventoryService(db, undefined as any);
      const orders = new OrderService(db, undefined, inventory);
      await payments.capturePayment({ ...s, amountMinor: 6000 });

      await orders.voidItem(s.orderId, s.itemIds[1], {
        tenantId: s.tenantId,
        reason: 'Vraćeno',
        allowSent: true,
      });

      expect(await readOrder(s.orderId)).toMatchObject({ status: 'closed', totalMinor: 6000 });
      const moves = await saleMovements(s.orderId);
      // The meal's ingredient only: the voided wine was never sold.
      expect(moves.map((m: any) => [m.inventoryProductId, Number(m.quantity)])).toEqual([
        [s.mealIngredientId, -1],
      ]);
    });

    it('C1 end to end: the removed item is voided on sync, the remaining payment closes the order, stock skips it', async () => {
      const s = await seedWithRecipes();
      const inventory = new InventoryService(db, undefined as any);
      const sync = new SyncService(
        db,
        new OrderService(db, undefined, inventory),
        new PaymentService(db, undefined, inventory),
        assertionService(),
        {} as any
      );
      const deviceId = crypto.randomUUID();
      const voidEvent = syncEvent(s.tenantId, s.orderId, 'order.item_voided.offline', {
        clientItemId: s.itemIds[1],
        ...(await signedEmployee(s.tenantId, ['orders.cancel_sent_item'])),
        reason: 'Uklonjeno pre slanja u kuhinju',
      });

      // Gateway outbox order: void the 4000 wine, then one 6000 payment closes the bill.
      expect((await sync.ingestEvent(s.tenantId, deviceId, voidEvent)).status).toBe('accepted');
      const pay = await sync.ingestEvent(
        s.tenantId,
        deviceId,
        syncEvent(s.tenantId, s.orderId, 'order.payment_recorded.offline', {
          clientPaymentId: crypto.randomUUID(),
          locationId: s.locationId,
          amountMinor: 6000,
          methodType: 'cash',
        })
      );
      expect(pay.status).toBe('accepted');

      expect(await readOrder(s.orderId)).toMatchObject({
        status: 'closed',
        totalMinor: 6000,
        paidMinor: 6000,
      });
      // Paid exactly the bill: no overpayment alarm.
      expect(await auditRows(s.orderId, 'order.overpaid')).toHaveLength(0);
      const [wine] = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.id, s.itemIds[1]));
      expect(wine.status).toBe('voided');
      const moves = await saleMovements(s.orderId);
      expect(moves.map((m: any) => m.inventoryProductId)).toEqual([s.mealIngredientId]);

      // A redelivery of the void after the close is a no-op, not a refusal or a second void.
      const historyBefore = await db
        .select({ n: count() })
        .from(schema.orderStatusHistory)
        .where(eq(schema.orderStatusHistory.orderId, s.orderId));
      const replay = await sync.ingestEvent(s.tenantId, deviceId, voidEvent);
      expect(replay.status).toBe('duplicate');
      const historyAfter = await db
        .select({ n: count() })
        .from(schema.orderStatusHistory)
        .where(eq(schema.orderStatusHistory.orderId, s.orderId));
      expect(Number(historyAfter[0].n)).toBe(Number(historyBefore[0].n));
      expect(await readOrder(s.orderId)).toMatchObject({ status: 'closed', totalMinor: 6000 });
    });

    // Review D2: the gateway sends an order's events in order, so an item still unknown when its
    // void arrives on an order the cloud HAS will never arrive (its add was refused and
    // dead-lettered). A 404 here was retried forever at the head of the order's queue.
    it('a void of an item the cloud never got, on an order it has, is refused 422 and audited', async () => {
      const s = await seedWithItemAndTable();
      const sync = new SyncService(
        db,
        new OrderService(db),
        payments,
        assertionService(),
        {} as any
      );
      const manager = await signedEmployee(s.tenantId, ['orders.cancel_sent_item']);
      const deviceId = crypto.randomUUID();
      const event = syncEvent(s.tenantId, s.orderId, 'order.item_voided.offline', {
        clientItemId: crypto.randomUUID(),
        ...manager,
      });

      await expect(sync.ingestEvent(s.tenantId, deviceId, event)).rejects.toBeInstanceOf(
        UnprocessableEntityException
      );

      expect(await readOrder(s.orderId)).toMatchObject({ totalMinor: 10000, status: 'draft' });
      const audits = await auditRows(event.eventId, 'sync.event_rejected');
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        actorId: deviceId,
        metadata: expect.objectContaining({ reason: 'item_not_on_cloud' }),
      });
    });

    it('a void whose ORDER has not arrived yet still fails 404 for retry and records nothing', async () => {
      const s = await seedWithItemAndTable();
      const sync = new SyncService(
        db,
        new OrderService(db),
        payments,
        assertionService(),
        {} as any
      );
      const manager = await signedEmployee(s.tenantId, ['orders.cancel_sent_item']);
      const event = syncEvent(s.tenantId, crypto.randomUUID(), 'order.item_voided.offline', {
        clientItemId: crypto.randomUUID(),
        ...manager,
      });

      await expect(sync.ingestEvent(s.tenantId, crypto.randomUUID(), event)).rejects.toBeInstanceOf(
        NotFoundException
      );
      expect(await auditRows(event.eventId, 'sync.event_rejected')).toHaveLength(0);
    });

    it('an item of ANOTHER tenant is not "found" through a forged order id (still 404)', async () => {
      const victim = await seedWithItemAndTable();
      const attacker = await seed();
      const sync = new SyncService(
        db,
        new OrderService(db),
        payments,
        assertionService(),
        {} as any
      );
      const manager = await signedEmployee(attacker.tenantId, ['orders.cancel_sent_item']);

      await expect(
        sync.ingestEvent(
          attacker.tenantId,
          crypto.randomUUID(),
          syncEvent(attacker.tenantId, victim.orderId, 'order.item_voided.offline', {
            clientItemId: victim.itemIds[1],
            ...manager,
          })
        )
      ).rejects.toBeInstanceOf(NotFoundException);
      const [wine] = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.id, victim.itemIds[1]));
      expect(wine.status).not.toBe('voided');
    });

    it('a payment void whose capture never arrived, on an order the cloud has, is refused 422', async () => {
      const s = await seed();
      const sync = new SyncService(
        db,
        new OrderService(db),
        payments,
        assertionService(),
        {} as any
      );
      const manager = await signedEmployee(s.tenantId, ['payments.void']);
      const event = syncEvent(s.tenantId, s.orderId, 'order.payment_voided.offline', {
        clientPaymentId: crypto.randomUUID(),
        ...manager,
      });

      await expect(sync.ingestEvent(s.tenantId, crypto.randomUUID(), event)).rejects.toBeInstanceOf(
        UnprocessableEntityException
      );
      const audits = await auditRows(event.eventId, 'sync.event_rejected');
      expect(audits[0]?.metadata).toMatchObject({ reason: 'payment_not_on_cloud' });
    });

    it('a payment void whose ORDER has not arrived (or is another tenant’s) still fails 404', async () => {
      const s = await seed();
      const other = await seed();
      const sync = new SyncService(
        db,
        new OrderService(db),
        payments,
        assertionService(),
        {} as any
      );
      const manager = await signedEmployee(s.tenantId, ['payments.void']);
      for (const orderId of [crypto.randomUUID(), other.orderId]) {
        await expect(
          sync.ingestEvent(
            s.tenantId,
            crypto.randomUUID(),
            syncEvent(s.tenantId, orderId, 'order.payment_voided.offline', {
              clientPaymentId: crypto.randomUUID(),
              ...manager,
            })
          )
        ).rejects.toBeInstanceOf(NotFoundException);
      }
    });

    it('a void for an item of an order the cloud already closed is rejected and audited, item untouched', async () => {
      const s = await seedWithItemAndTable();
      await payments.capturePayment({ ...s, amountMinor: 10000 });
      const sync = new SyncService(
        db,
        new OrderService(db),
        payments,
        assertionService(),
        {} as any
      );
      const deviceId = crypto.randomUUID();
      const event = syncEvent(s.tenantId, s.orderId, 'order.item_voided.offline', {
        clientItemId: s.itemIds[1],
        ...(await signedEmployee(s.tenantId, ['orders.cancel_sent_item'])),
      });

      const res = await sync.ingestEvent(s.tenantId, deviceId, event);

      expect(res.status).toBe('rejected');
      const [wine] = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.id, s.itemIds[1]));
      expect(wine.status).not.toBe('voided');
      const audits = await auditRows(event.eventId, 'sync.event_rejected');
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        actorId: deviceId,
        metadata: expect.objectContaining({ reason: 'order_not_open' }),
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Task 5: cash vs card in the reports
  // ---------------------------------------------------------------------------

  describe('Task 5: payments by method and the cash-session summary', () => {
    /**
     * One 10000 bill settled as 6000 cash + 4000 card, with a 1000 card share
     * voided in between (the waiter keyed the wrong amount). The voided share
     * is a real row with status 'voided' — exactly what the reports must skip.
     */
    async function settleSplitWithVoidedCard(s: Awaited<ReturnType<typeof seed>>) {
      await payments.capturePayment({
        tenantId: s.tenantId,
        locationId: s.locationId,
        orderId: s.orderId,
        amountMinor: 6000,
        methodType: 'cash',
        cashSessionId: s.cashSessionId,
      });
      const wrong = await payments.capturePayment({
        tenantId: s.tenantId,
        locationId: s.locationId,
        orderId: s.orderId,
        amountMinor: 1000,
        methodType: 'card',
      });
      await payments.voidPayment(wrong.id, s.tenantId, { reason: 'Pogrešan iznos' });
      await payments.capturePayment({
        tenantId: s.tenantId,
        locationId: s.locationId,
        orderId: s.orderId,
        amountMinor: 4000,
        methodType: 'card',
      });
      expect(await readOrder(s.orderId)).toMatchObject({ paidMinor: 10000, status: 'closed' });
    }

    it('paymentsByMethod excludes voided and splits cash/card', async () => {
      const s = await seed();
      await settleSplitWithVoidedCard(s);
      const analytics = new AnalyticsService(db);

      const rows = await analytics.paymentsByMethod({
        locationId: s.locationId,
        tenantId: s.tenantId,
        from: '2026-09-30',
        to: '2026-09-30',
      });

      expect(rows).toEqual([
        { methodType: 'cash', paymentCount: 1, amountMinor: 6000 },
        { methodType: 'card', paymentCount: 1, amountMinor: 4000 },
      ]);
    });

    it("paymentsByMethod never reads another tenant's payments through its location id", async () => {
      const victim = await seed();
      await settleSplitWithVoidedCard(victim);
      const attacker = await seed();
      const analytics = new AnalyticsService(db);

      // The location id is client-supplied; only the tenant predicate stops it.
      const rows = await analytics.paymentsByMethod({
        locationId: victim.locationId,
        tenantId: attacker.tenantId,
      });

      expect(rows).toEqual([]);
      // Same query with the right tenant does see them — the empty answer above
      // is the tenant predicate, not an empty location.
      const own = await analytics.paymentsByMethod({
        locationId: victim.locationId,
        tenantId: victim.tenantId,
      });
      expect(own).toHaveLength(2);
    });

    it('cash session summary counts only cash as expected cash, card separately', async () => {
      const s = await seed();
      await db
        .update(schema.cashSessions)
        .set({ openingFloatMinor: 1000 })
        .where(eq(schema.cashSessions.id, s.cashSessionId));
      const [session] = await db
        .select()
        .from(schema.cashSessions)
        .where(eq(schema.cashSessions.id, s.cashSessionId));

      // A cash share voided before the split: its sale is refunded in the drawer
      // and must not count as a cash sale either.
      const voidedCash = await payments.capturePayment({
        tenantId: s.tenantId,
        locationId: s.locationId,
        orderId: s.orderId,
        amountMinor: 2000,
        methodType: 'cash',
        cashSessionId: s.cashSessionId,
      });
      await payments.voidPayment(voidedCash.id, s.tenantId, {});
      await settleSplitWithVoidedCard(s);

      // A card payment captured an hour BEFORE the session opened belongs to
      // the previous shift, not this one.
      await db.insert(schema.payments).values({
        tenantId: s.tenantId,
        locationId: s.locationId,
        orderId: s.orderId,
        methodType: 'card',
        status: 'captured',
        amountMinor: 700,
        capturedAt: new Date(new Date(session.openedAt).getTime() - 60 * 60 * 1000),
      });

      const summary = await payments.getCashSessionSummary(s.cashSessionId, s.tenantId);

      expect(summary).toEqual({
        // float 1000 + sale 2000 - refund 2000 + sale 6000; card never enters the drawer
        expectedCashMinor: 7000,
        cashSalesMinor: 6000,
        cardSalesMinor: 4000,
        cardPaymentCount: 1,
      });
    });

    it('a CLOSED session reports the same expected cash as the close, not the counted cash added on top', async () => {
      const s = await seed();
      await db
        .update(schema.cashSessions)
        .set({ openingFloatMinor: 1000 })
        .where(eq(schema.cashSessions.id, s.cashSessionId));
      await settleSplitWithVoidedCard(s);

      // Counted 6800 against an expected 7000 (float 1000 + cash sale 6000):
      // closing writes a `close_count` movement of 6800, which is a count of
      // the drawer, not money entering it.
      await payments.closeCashSession(s.cashSessionId, { closingCountMinor: 6800 }, s.tenantId);
      const [closed] = await db
        .select()
        .from(schema.cashSessions)
        .where(eq(schema.cashSessions.id, s.cashSessionId));
      expect(closed).toMatchObject({
        status: 'closed',
        expectedCashMinor: 7000,
        varianceMinor: -200,
      });

      const summary = await payments.getCashSessionSummary(s.cashSessionId, s.tenantId);

      expect(summary.expectedCashMinor).toBe(7000);
      expect(summary.cashSalesMinor).toBe(6000);
      expect(summary.cardSalesMinor).toBe(4000);
    });

    it("another tenant's session is NotFound", async () => {
      const a = await seed();
      const b = await seed();
      await expect(
        payments.getCashSessionSummary(a.cashSessionId, b.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
