import * as crypto from 'node:crypto';
import { UnprocessableEntityException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { and, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { PaymentService } from '../../src/modules/payments/payment.service';
import { ItemHasPaymentError, OrderService } from '../../src/modules/orders/order.service';
import { SyncService } from '../../src/modules/sync/sync.service';
import { SyncEventDto, findMalformedPayloadId } from '../../src/modules/sync/sync.dto';
import { RbacService } from '../../src/modules/auth/rbac.service';
import { EmployeeService } from '../../src/modules/auth/employee.service';
import { EmployeeAssertionService } from '../../src/modules/auth/employee-assertion.service';
import { Ed25519Service } from '../../src/common/crypto/ed25519.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Split by items over offline sync (PR-2): order.payment_recorded.offline carries optional
 * allocations, order.item_voided.offline for a paid line is a permanent refusal. Real SQL, real
 * SyncService; each test goes red when its guard is removed (mutations are listed in the PR).
 */
describe('Split by items over sync (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let payments: PaymentService;
  let orders: OrderService;
  let sync: SyncService;

  const SIGNING_KEY = crypto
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
            ? SIGNING_KEY
            : k === 'employeeAssertion.keyId'
              ? 'pg'
              : undefined,
      } as any,
      new Ed25519Service()
    );
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    payments = new PaymentService(db);
    orders = new OrderService(db as any);
    sync = new SyncService(db as any, orders, payments, assertionService(), {} as any);
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  type Bill = Awaited<ReturnType<typeof seedBill>>;

  async function seedTenant() {
    const suffix = `ssbi-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: `t-${suffix}` })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [loc] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: le.id,
        name: `L ${suffix}`,
        code: `l-${suffix}`,
      })
      .returning();
    return { tenantId: tenant.id as string, locationId: loc.id as string };
  }

  async function seedBill(lines: number[], tenant?: { tenantId: string; locationId: string }) {
    const t = tenant ?? (await seedTenant());
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: t.tenantId,
        locationId: t.locationId,
        orderNumber: Math.floor(Math.random() * 1_000_000),
        businessDate: '2026-12-19',
        status: 'open',
        subtotalMinor: lines.reduce((a, b) => a + b, 0),
        totalMinor: lines.reduce((a, b) => a + b, 0),
      })
      .returning();
    const items: string[] = [];
    for (const [i, line] of lines.entries()) {
      const [it] = await db
        .insert(schema.orderItems)
        .values({
          orderId: order.id,
          productName: `P${i}`,
          quantity: 1,
          unitPriceMinor: line,
          lineTotalMinor: line,
          displayOrder: i,
        })
        .returning();
      items.push(it.id);
    }
    return { ...t, orderId: order.id as string, items, deviceId: crypto.randomUUID() };
  }

  /** The envelope the gateway's outbox worker POSTs (see the PR description). */
  const envelope = (b: Bill, eventType: string, payload: Record<string, unknown>) =>
    ({
      eventId: crypto.randomUUID(),
      tenantId: b.tenantId,
      gatewayId: 'gw-test',
      aggregateType: 'order',
      aggregateId: b.orderId,
      eventType,
      occurredAt: new Date().toISOString(),
      payload: { clientOrderId: b.orderId, ...payload },
    }) as any;

  const paymentEvent = (b: Bill, payload: Record<string, unknown>) =>
    envelope(b, 'order.payment_recorded.offline', {
      clientPaymentId: crypto.randomUUID(),
      locationId: b.locationId,
      methodType: 'cash',
      ...payload,
    });

  const ingest = (b: Bill, event: any) =>
    sync.ingestEvent(b.tenantId, b.deviceId, event, b.locationId);

  const balances = async (b: Bill) => orders.getItemBalances(b.orderId, b.tenantId);
  const remaining = async (b: Bill) => (await balances(b)).map((x) => x.remainingMinor);
  const paymentsOf = async (b: Bill) =>
    db.select().from(schema.payments).where(eq(schema.payments.orderId, b.orderId));
  const allocationsOf = async (paymentId: string) =>
    db
      .select()
      .from(schema.paymentAllocations)
      .where(eq(schema.paymentAllocations.paymentId, paymentId));
  const auditsOf = async (b: Bill, action: string) =>
    db
      .select()
      .from(schema.auditLogs)
      .where(and(eq(schema.auditLogs.tenantId, b.tenantId), eq(schema.auditLogs.action, action)));

  async function signedEmployee(tenantId: string, perms: string[]) {
    const [employee] = await db
      .insert(schema.employees)
      .values({ tenantId, firstName: 'Test', lastName: perms.join('+') })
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
    const { assertion } = await assertionService().issue(tenantId, employee.id);
    return { employeeId: employee.id as string, employeeAssertion: assertion };
  }

  describe('order.payment_recorded.offline with allocations', () => {
    it('applies them: the lines are charged, the payment keeps its single tender', async () => {
      const b = await seedBill([1000, 500]);
      const event = paymentEvent(b, {
        amountMinor: 1200,
        allocations: [
          { orderItemId: b.items[0], amountMinor: 1000 },
          { orderItemId: b.items[1], amountMinor: 200 },
        ],
      });
      expect((await ingest(b, event)).status).toBe('accepted');

      const [p] = await paymentsOf(b);
      expect(p.id).toBe(event.payload.clientPaymentId);
      expect(p.amountMinor).toBe(1200);
      const rows = await allocationsOf(p.id);
      expect(rows.map((r) => [r.orderItemId, r.amountMinor, r.tenantId]).sort()).toEqual(
        [
          [b.items[0], 1000, b.tenantId],
          [b.items[1], 200, b.tenantId],
        ].sort()
      );
      expect(await remaining(b)).toEqual([0, 300]);
    });

    it('an unknown, foreign or voided orderItemId falls back to the whole-amount row, audited, money kept', async () => {
      const b = await seedBill([1000, 500]);
      const other = await seedBill([300]);
      await db
        .update(schema.orderItems)
        .set({ status: 'voided', voidedAt: new Date() })
        .where(eq(schema.orderItems.id, b.items[1]));
      for (const bad of [crypto.randomUUID(), other.items[0], b.items[1]]) {
        const event = paymentEvent(b, {
          amountMinor: 100,
          allocations: [{ orderItemId: bad, amountMinor: 100 }],
        });
        expect((await ingest(b, event)).status).toBe('accepted');
        const rows = await allocationsOf(event.payload.clientPaymentId);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ orderItemId: null, amountMinor: 100 });
      }
      expect(await auditsOf(b, 'payment.allocations_discarded')).toHaveLength(3);
    });

    it('one line split between two payers is two events on the same orderItemId', async () => {
      const b = await seedBill([1000, 500]);
      for (const share of [500, 500]) {
        await ingest(
          b,
          paymentEvent(b, {
            amountMinor: share,
            allocations: [{ orderItemId: b.items[0], amountMinor: share }],
          })
        );
      }
      expect(await remaining(b)).toEqual([0, 500]);
      expect(await paymentsOf(b)).toHaveLength(2);
    });

    it('a redelivered event is a duplicate: one payment, allocations written once', async () => {
      const b = await seedBill([1000]);
      const event = paymentEvent(b, {
        amountMinor: 400,
        allocations: [{ orderItemId: b.items[0], amountMinor: 400 }],
      });
      expect((await ingest(b, event)).status).toBe('accepted');
      expect((await ingest(b, event)).status).toBe('duplicate');
      // same payment id under a NEW eventId (outbox re-minted) is the same payment as well
      await ingest(b, { ...event, eventId: crypto.randomUUID() });
      expect(await paymentsOf(b)).toHaveLength(1);
      expect(await remaining(b)).toEqual([600]);
    });
  });

  describe('compatibility', () => {
    it('a payload WITHOUT the field behaves exactly as before: one whole-amount row', async () => {
      const b = await seedBill([1000, 500]);
      const event = paymentEvent(b, { amountMinor: 700 });
      expect((await ingest(b, event)).status).toBe('accepted');
      const [p] = await paymentsOf(b);
      const rows = await allocationsOf(p.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ orderItemId: null, amountMinor: 700, tenantId: b.tenantId });
      // names no line: the lines share what the bill still owes (1500 - 700)
      expect((await remaining(b)).reduce((s, v) => s + v, 0)).toBe(800);
    });

    it('null and an empty list are the old payload too', async () => {
      const b = await seedBill([1000]);
      await ingest(b, paymentEvent(b, { amountMinor: 100, allocations: null }));
      await ingest(b, paymentEvent(b, { amountMinor: 100, allocations: [] }));
      const ps = await paymentsOf(b);
      expect(ps).toHaveLength(2);
      for (const p of ps) expect((await allocationsOf(p.id))[0].orderItemId).toBeNull();
    });

    it('old and new payments on one bill: paid never goes past the total and the bill closes', async () => {
      const b = await seedBill([1000, 500]);
      await ingest(b, paymentEvent(b, { amountMinor: 400 })); // old shape
      await ingest(
        b,
        paymentEvent(b, {
          amountMinor: 1100,
          allocations: [
            // what is left after the 400 whole-amount payment, shared 2:1 between the lines
            { orderItemId: b.items[0], amountMinor: 733 },
            { orderItemId: b.items[1], amountMinor: 367 },
          ],
        })
      );
      const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, b.orderId));
      expect(o.paidMinor).toBe(1500);
      expect(o.status).toBe('closed');
      expect(await auditsOf(b, 'order.overpaid')).toHaveLength(0);
    });
  });

  describe('refusals and fallbacks', () => {
    it('allocations that do not add up to the tender: refused 422, audited, NOTHING recorded', async () => {
      const b = await seedBill([1000]);
      const event = paymentEvent(b, {
        amountMinor: 500,
        allocations: [{ orderItemId: b.items[0], amountMinor: 400 }],
      });
      await expect(ingest(b, event)).rejects.toBeInstanceOf(UnprocessableEntityException);
      await expect(ingest(b, event)).rejects.toThrow(
        'SYNC_PAYMENT_REFUSED: allocations_sum_mismatch'
      );
      expect(await paymentsOf(b)).toHaveLength(0);
      const audits = (await auditsOf(b, 'sync.event_rejected')).filter(
        (a) => a.resourceId === event.eventId
      );
      expect(audits).toHaveLength(2); // one per delivery attempt, like every refused event
      expect(audits[0].metadata).toMatchObject({ reason: 'allocations_sum_mismatch' });
    });

    it.each([
      ['unknown line', (_b: Bill) => crypto.randomUUID()],
      ['line of another order of the same tenant', null],
      ['line of another tenant', null],
      ['voided line', null],
    ])('%s: the money is kept as a whole-amount row and audited', async (name, pick) => {
      const b = await seedBill([1000, 500]);
      let target: string;
      if (name === 'unknown line') target = (pick as any)(b);
      else if (name.startsWith('line of another order')) {
        target = (await seedBill([700], b)).items[0];
      } else if (name.startsWith('line of another tenant')) {
        target = (await seedBill([700])).items[0];
      } else {
        await orders.voidItem(b.orderId, b.items[1], { tenantId: b.tenantId, allowSent: true });
        target = b.items[1];
      }
      const event = paymentEvent(b, {
        amountMinor: 300,
        allocations: [{ orderItemId: target, amountMinor: 300 }],
      });
      expect((await ingest(b, event)).status).toBe('accepted');

      const [p] = await paymentsOf(b);
      const rows = await allocationsOf(p.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ orderItemId: null, amountMinor: 300 });
      const audits = (await auditsOf(b, 'payment.allocations_discarded')).filter(
        (a) => a.resourceId === p.id
      );
      expect(audits).toHaveLength(1);
      expect((await orders.getItemBalances(b.orderId, b.tenantId))[0].allocatedMinor).toBe(0);
    });

    it('an over-allocated line is NOT refused (money taken): recorded and audited order.overpaid scope item', async () => {
      const b = await seedBill([1000, 1000]);
      await ingest(
        b,
        paymentEvent(b, {
          amountMinor: 1000,
          allocations: [{ orderItemId: b.items[0], amountMinor: 1000 }],
        })
      );
      const late = paymentEvent(b, {
        amountMinor: 300,
        allocations: [{ orderItemId: b.items[0], amountMinor: 300 }],
      });
      expect((await ingest(b, late)).status).toBe('accepted');

      const rows = await allocationsOf(late.payload.clientPaymentId);
      expect(rows).toEqual([
        expect.objectContaining({ orderItemId: b.items[0], amountMinor: 300 }),
      ]);
      const audits = (await auditsOf(b, 'order.overpaid')).filter(
        (a) => a.resourceId === b.orderId
      );
      expect(audits).toHaveLength(1);
      expect(audits[0].metadata).toMatchObject({ scope: 'item' });
    });
  });

  describe('order.item_voided.offline for a paid line', () => {
    it('is refused 422 item_paid_on_cloud (permanent, audited); the line stays', async () => {
      const b = await seedBill([1000, 500]);
      await ingest(
        b,
        paymentEvent(b, {
          amountMinor: 100,
          allocations: [{ orderItemId: b.items[0], amountMinor: 100 }],
        })
      );
      const actor = await signedEmployee(b.tenantId, ['orders.add_item']);
      const event = envelope(b, 'order.item_voided.offline', {
        clientItemId: b.items[0],
        wasSent: false,
        reason: 'Greška',
        ...actor,
      });

      await expect(ingest(b, event)).rejects.toBeInstanceOf(UnprocessableEntityException);
      await expect(ingest(b, event)).rejects.toThrow('SYNC_VOID_REFUSED: item_paid_on_cloud');
      const [item] = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.id, b.items[0]));
      expect(item.status).not.toBe('voided');
      const audits = (await auditsOf(b, 'sync.event_rejected')).filter(
        (a) => a.resourceId === event.eventId
      );
      expect(audits.length).toBeGreaterThanOrEqual(1);
      expect(audits[0].metadata).toMatchObject({ reason: 'item_paid_on_cloud' });
    });

    it('an unpaid line still voids normally, and so does the paid one once its payment is voided', async () => {
      const b = await seedBill([1000, 500]);
      const paid = paymentEvent(b, {
        amountMinor: 100,
        allocations: [{ orderItemId: b.items[0], amountMinor: 100 }],
      });
      await ingest(b, paid);
      const actor = await signedEmployee(b.tenantId, ['orders.add_item']);
      const voidLine = (id: string) =>
        envelope(b, 'order.item_voided.offline', {
          clientItemId: id,
          wasSent: false,
          ...actor,
        });
      expect((await ingest(b, voidLine(b.items[1]))).status).toBe('accepted');
      await payments.voidPayment(paid.payload.clientPaymentId, b.tenantId, {});
      expect((await ingest(b, voidLine(b.items[0]))).status).toBe('accepted');
    });

    it('over HTTP the same refusal is a 409 carrying code ItemHasPayment', async () => {
      const b = await seedBill([1000]);
      await payments.capturePayment({
        tenantId: b.tenantId,
        locationId: b.locationId,
        orderId: b.orderId,
        methodType: 'cash',
        amountMinor: 100,
        allocations: [{ orderItemId: b.items[0], amountMinor: 100 }],
      });
      const err = await orders
        .voidItem(b.orderId, b.items[0], { tenantId: b.tenantId, allowSent: true })
        .catch((e) => e);
      expect(err).toBeInstanceOf(ItemHasPaymentError);
      expect(err.getStatus()).toBe(409);
      expect(err.getResponse()).toMatchObject({ code: 'ItemHasPayment' });
    });
  });

  describe('payload validation at the DTO boundary (400, dead-lettered by the outbox)', () => {
    const ids = {
      clientOrderId: crypto.randomUUID(),
      clientPaymentId: crypto.randomUUID(),
      locationId: crypto.randomUUID(),
    };
    const good = { orderItemId: crypto.randomUUID(), amountMinor: 100 };
    const bad = (allocations: unknown) =>
      findMalformedPayloadId('order.payment_recorded.offline', ids.clientOrderId, {
        ...ids,
        amountMinor: 100,
        allocations,
      });

    it('accepts absent, null, empty and well-formed lists', () => {
      expect(bad(undefined)).toBeNull();
      expect(bad(null)).toBeNull();
      expect(bad([])).toBeNull();
      expect(bad([good, { ...good, amountMinor: 1 }])).toBeNull();
    });

    it.each([
      ['not a list', { orderItemId: 'x' }, 'payload.allocations'],
      ['element not an object', [5], 'payload.allocations[0].orderItemId'],
      [
        'orderItemId not a UUID',
        [{ ...good, orderItemId: 'nope' }],
        'payload.allocations[0].orderItemId',
      ],
      ['amount 0', [good, { ...good, amountMinor: 0 }], 'payload.allocations[1].amountMinor'],
      ['amount negative', [{ ...good, amountMinor: -5 }], 'payload.allocations[0].amountMinor'],
      ['amount fractional', [{ ...good, amountMinor: 1.5 }], 'payload.allocations[0].amountMinor'],
      ['amount a string', [{ ...good, amountMinor: '100' }], 'payload.allocations[0].amountMinor'],
      ['too many', Array.from({ length: 201 }, () => good), 'payload.allocations'],
    ])('rejects %s', (_n, value, path) => {
      expect(bad(value)).toBe(path);
    });

    it('through class-validator the failure names the allocation, and other event types are untouched', async () => {
      const dto = plainToInstance(SyncEventDto, {
        eventId: crypto.randomUUID(),
        aggregateType: 'order',
        aggregateId: ids.clientOrderId,
        eventType: 'order.payment_recorded.offline',
        payload: {
          ...ids,
          amountMinor: 100,
          allocations: [{ orderItemId: 'nope', amountMinor: 1 }],
        },
      });
      const errors = await validate(dto);
      expect(JSON.stringify(errors)).toContain('SYNC_EVENT_INVALID_ALLOCATION');
      const other = plainToInstance(SyncEventDto, {
        eventId: crypto.randomUUID(),
        aggregateType: 'order',
        aggregateId: ids.clientOrderId,
        eventType: 'order.created.offline',
        payload: {
          clientOrderId: ids.clientOrderId,
          locationId: ids.locationId,
          allocations: 'junk',
        },
      });
      expect(await validate(other)).toEqual([]);
    });
  });
});
