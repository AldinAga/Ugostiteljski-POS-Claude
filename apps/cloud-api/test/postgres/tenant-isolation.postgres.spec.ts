import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { AnalyticsService } from '../../src/modules/analytics/analytics.service';
import { AuditService } from '../../src/modules/audit/audit.service';
import { EmployeeService } from '../../src/modules/auth/employee.service';
import { RoleService } from '../../src/modules/auth/role.service';
import { CatalogService } from '../../src/modules/catalog/catalog.service';
import { DeviceService } from '../../src/modules/devices/device.service';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { NotificationsService } from '../../src/modules/notifications/notifications.service';
import { OrderService } from '../../src/modules/orders/order.service';
import { PaymentService } from '../../src/modules/payments/payment.service';
import { KdsService } from '../../src/modules/kds/kds.service';
import { AreaService } from '../../src/modules/tenant/area.service';
import { TableService } from '../../src/modules/tenant/table.service';
import { LocationService } from '../../src/modules/tenant/location.service';
import { LegalEntityService } from '../../src/modules/tenant/legal-entity.service';
import { ShiftService } from '../../src/modules/shifts/shift.service';
import { RosterService } from '../../src/modules/shifts/shift-roster.service';
import { ShiftReportingService } from '../../src/modules/shifts/shift-reporting.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Proves tenant scoping holds in the SQL that actually runs.
 *
 * WHY THIS CANNOT BE A UNIT TEST HERE:
 *
 * Most services are covered against hand-rolled fake DB harnesses, which
 * evaluate only the predicates someone taught them. A harness that does not
 * understand a predicate does not reject it — it ignores it, and the test goes
 * green whether or not the predicate is there. That has already produced a
 * vacuous pass in this repository (the payments harness could not evaluate
 * `IS NULL`). Tenant scoping is the single worst thing to be wrong about
 * silently, so it gets asserted against Postgres, which cannot ignore a `WHERE`
 * clause.
 *
 * THE SHAPE OF EVERY TEST BELOW, AND WHY IT IS THAT SHAPE:
 *
 * Two complete tenants are seeded. Every assertion then asks tenant A for a row
 * that belongs to tenant B — by B's own id, or through B's own location id.
 * That matters: a query whose tenant predicate is deleted still finds the row
 * by primary key and returns it, so the test fails. A test that asked A for a
 * row that does not exist at all would pass with or without the predicate, and
 * would be worth nothing.
 *
 * Location ids are used as the attacker's handle on purpose. They arrive from
 * the client, they are not authorization, and two of the paths below were
 * scoped by nothing else until this spec was written.
 */
describe('Tenant isolation — real SQL', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  let orders: OrderService;
  let payments: PaymentService;
  let notifications: NotificationsService;
  let inventory: InventoryService;
  let employees: EmployeeService;
  let devices: DeviceService;
  let catalog: CatalogService;
  let roles: RoleService;
  let analytics: AnalyticsService;
  let audit: AuditService;
  let kds: KdsService;
  let areas: AreaService;
  let tablesService: TableService;
  let locations: LocationService;
  let legalEntities: LegalEntityService;
  let shifts: ShiftService;
  let roster: RosterService;
  let shiftReporting: ShiftReportingService;

  interface SeededTenant {
    tenantId: string;
    legalEntityId: string;
    locationId: string;
    employeeId: string;
    areaId: string;
    tableId: string;
    roleId: string;
    stationId: string;
    productId: string;
    orderId: string;
    orderItemId: string;
    paymentId: string;
    cashSessionId: string;
    deviceId: string;
    inventoryProductId: string;
    notificationEventId: string;
    shiftId: string;
    rosterEntryId: string;
  }

  let a: SeededTenant;
  let b: SeededTenant;

  /**
   * One complete tenant: everything the read paths under test can return.
   *
   * `label` keeps the unique indexes apart — employees are unique per
   * (tenant, code) and (tenant, email), warehouses per (tenant, code), areas
   * per (location, code) — and also makes a failure message say WHICH tenant's
   * row leaked rather than showing two indistinguishable uuids.
   */
  async function seedTenant(label: string): Promise<SeededTenant> {
    const suffix = `${label}-${Date.now()}`;

    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${label}`, slug: `tenant-${suffix}` })
      .returning();

    const [legalEntity] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${label}`, isDefault: true })
      .returning();

    const [location] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: legalEntity.id,
        name: `Location ${label}`,
        code: `loc-${suffix}`,
      })
      .returning();

    const [employee] = await db
      .insert(schema.employees)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        firstName: `Employee`,
        lastName: label,
        email: `employee-${suffix}@example.test`,
        employeeCode: `emp-${suffix}`,
      })
      .returning();

    const [area] = await db
      .insert(schema.areas)
      .values({ locationId: location.id, name: `Area ${label}`, code: `area-${suffix}` })
      .returning();

    const [table] = await db
      .insert(schema.tables)
      .values({ areaId: area.id, number: 1, name: `Sto ${label}`, status: 'available' })
      .returning();

    const [role] = await db
      .insert(schema.roles)
      .values({ tenantId: tenant.id, name: `Uloga ${label}` })
      .returning();

    const [station] = await db
      .insert(schema.kitchenStations)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        code: `st-${suffix}`,
        name: `Stanica ${label}`,
      })
      .returning();

    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        employeeId: employee.id,
        // Unique per (location, orderNumber, businessDate); each tenant has its
        // own location, so a fixed number is safe and keeps the fixture legible.
        orderNumber: 1,
        businessDate: '2026-09-07',
        status: 'open',
        totalMinor: 5000,
      })
      .returning();

    const [orderItem] = await db
      .insert(schema.orderItems)
      .values({
        orderId: order.id,
        productName: `Stavka ${label}`,
        quantity: 2,
        unitPriceMinor: 1000,
        lineTotalMinor: 2000,
        status: 'pending',
      })
      .returning();

    const [payment] = await db
      .insert(schema.payments)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        orderId: order.id,
        methodType: 'cash',
        status: 'captured',
        amountMinor: 5000,
        reference: `ref-${suffix}`,
      })
      .returning();

    const [cashSession] = await db
      .insert(schema.cashSessions)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        employeeId: employee.id,
        openingFloatMinor: 10000,
      })
      .returning();

    const [device] = await db
      .insert(schema.devices)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        deviceType: 'pos',
        name: `Device ${label}`,
        credentialHash: `hash-${suffix}`,
      })
      .returning();

    const [product] = await db
      .insert(schema.products)
      .values({
        tenantId: tenant.id,
        name: `Proizvod ${label}`,
        sku: `prod-${suffix}`,
        basePriceMinor: 1000,
      })
      .returning();

    const [uom] = await db
      .insert(schema.unitsOfMeasure)
      .values({
        tenantId: tenant.id,
        code: `uom-${suffix}`,
        name: 'Komad',
        abbreviation: 'kom',
      })
      .returning();

    const [warehouse] = await db
      .insert(schema.warehouses)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        name: `Warehouse ${label}`,
        code: `wh-${suffix}`,
      })
      .returning();

    const [inventoryProduct] = await db
      .insert(schema.inventoryProducts)
      .values({
        tenantId: tenant.id,
        unitOfMeasureId: uom.id,
        name: `Roba ${label}`,
        sku: `sku-${suffix}`,
      })
      .returning();

    await db.insert(schema.inventoryLevels).values({
      tenantId: tenant.id,
      warehouseId: warehouse.id,
      inventoryProductId: inventoryProduct.id,
      quantityOnHand: '42',
    });

    const [notificationEvent] = await db
      .insert(schema.notificationEvents)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        eventType: 'test.event',
        dedupKey: `dedup-${suffix}`,
        title: `Događaj ${label}`,
      })
      .returning();

    await db.insert(schema.notificationDeliveries).values({
      tenantId: tenant.id,
      notificationEventId: notificationEvent.id,
      employeeId: employee.id,
      channel: 'in_app',
      status: 'delivered',
      // Both real code paths that set status:'delivered' (NotificationDispatchService
      // and NotificationsService) set deliveredAt in the same statement — a fixture
      // that skips it produces a row no real code path can produce. Invisible under
      // PGlite (each file effectively got its own instance); surfaced the moment this
      // tier ran against one REAL, PERSISTENT server shared across spec files, by
      // notification-invariants.postgres.spec.ts's table-wide invariant scan.
      deliveredAt: new Date(),
    });

    const [shift] = await db
      .insert(schema.shifts)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        employeeId: employee.id,
        status: 'open',
      })
      .returning();

    const [rosterEntry] = await db
      .insert(schema.shiftRosterEntries)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        employeeId: employee.id,
        scheduledStart: new Date('2026-01-01T08:00:00Z'),
        scheduledEnd: new Date('2026-01-01T16:00:00Z'),
        status: 'scheduled',
      })
      .returning();

    return {
      tenantId: tenant.id,
      legalEntityId: legalEntity.id,
      locationId: location.id,
      employeeId: employee.id,
      areaId: area.id,
      tableId: table.id,
      roleId: role.id,
      stationId: station.id,
      productId: product.id,
      orderId: order.id,
      orderItemId: orderItem.id,
      paymentId: payment.id,
      cashSessionId: cashSession.id,
      deviceId: device.id,
      inventoryProductId: inventoryProduct.id,
      notificationEventId: notificationEvent.id,
      shiftId: shift.id,
      rosterEntryId: rosterEntry.id,
    };
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();

    // Collaborators these services take for their WRITE paths only. Passing
    // undefined is deliberate and safe here: every method exercised below is a
    // read, and a read that started touching the rule engine or the password
    // hasher would fail loudly on the undefined rather than pass quietly.
    orders = new OrderService(db);
    payments = new PaymentService(db);
    notifications = new NotificationsService(db, undefined as never, undefined as never);
    inventory = new InventoryService(db, undefined as never);
    employees = new EmployeeService(
      db,
      undefined as never,
      'postgres-tier-pin-lookup-key-not-a-secret-0123456789'
    );
    devices = new DeviceService(db);
    catalog = new CatalogService(db);
    roles = new RoleService(db);
    analytics = new AnalyticsService(db);
    audit = new AuditService(db);
    kds = new KdsService(db);
    areas = new AreaService(db);
    tablesService = new TableService(db);
    locations = new LocationService(db);
    legalEntities = new LegalEntityService(db);
    roster = new RosterService(db);
    shifts = new ShiftService(db, roster);
    shiftReporting = new ShiftReportingService(db, shifts);

    a = await seedTenant('a');
    b = await seedTenant('b');
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('seeds two genuinely distinct tenants', () => {
    // Non-vacuity for everything below: if the fixture ever collapsed into one
    // tenant, every "A cannot see B" assertion would hold trivially and this
    // whole suite would be green while proving nothing.
    expect(a.tenantId).not.toBe(b.tenantId);
    expect(a.locationId).not.toBe(b.locationId);
    expect(a.orderId).not.toBe(b.orderId);
  });

  describe('orders', () => {
    it('does not return another tenant order fetched by its id', async () => {
      // Rejects rather than returning null: a foreign id is indistinguishable
      // from a nonexistent one to the caller, which is the right answer — it
      // must not confirm that the order exists somewhere.
      await expect(orders.findById(b.orderId, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );
      // The row is really there — otherwise the assertion above passes because
      // nothing exists, not because scoping worked.
      await expect(orders.findById(b.orderId, b.tenantId)).resolves.toMatchObject({
        id: b.orderId,
      });
    });

    it('does not list another tenant orders through their location id', async () => {
      const leaked = await orders.list({ locationId: b.locationId, tenantId: a.tenantId });
      expect(leaked).toEqual([]);

      const own = await orders.list({ locationId: b.locationId, tenantId: b.tenantId });
      expect(own.map((o: { id: string }) => o.id)).toEqual([b.orderId]);
    });

    /*
     * THE MUTATORS, AND WHY THEY ARE THE POINT OF THIS BLOCK.
     *
     * `ensureOrder`'s single conditional predicate is the tenant boundary for
     * SIX mutating endpoints — addItem, sendItemsToKitchen, changeStatus,
     * voidItem, updateItemQuantity and setTip. Before these cases, no
     * test in the repository could detect its removal: this tier covered
     * `findById` and `list` and stopped there, and every unit test of those
     * mutators runs against a harness whose `where` ignores its argument.
     *
     * Delete that one line and every write endpoint becomes cross-tenant
     * writable while the whole suite stays green. That is the highest untested
     * blast radius in the codebase, and it is what these six cases close.
     *
     * Each asserts the ROW afterwards, not just the rejection: a method that
     * threw for some unrelated reason would otherwise look like scoping.
     */

    async function orderRow(id: string) {
      const [row] = await db.select().from(schema.orders).where(eq(schema.orders.id, id));
      return row;
    }

    async function itemRow(id: string) {
      const [row] = await db.select().from(schema.orderItems).where(eq(schema.orderItems.id, id));
      return row;
    }

    it('does not add an item to another tenant order', async () => {
      const before = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.orderId, b.orderId));

      await expect(
        orders.addItem(
          b.orderId,
          { productName: 'Ubačeno', quantity: 1, unitPriceMinor: 100 },
          { tenantId: a.tenantId, priceSource: 'catalog', discountAllowed: false }
        )
      ).rejects.toBeInstanceOf(NotFoundException);

      const after = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.orderId, b.orderId));
      expect(after).toHaveLength(before.length);
    });

    it('does not change the status of another tenant order', async () => {
      await expect(
        orders.changeStatus(b.orderId, 'cancelled', { tenantId: a.tenantId })
      ).rejects.toBeInstanceOf(NotFoundException);

      expect((await orderRow(b.orderId)).status).toBe('open');
    });

    it('does not set a tip on another tenant order', async () => {
      await expect(orders.setTip(b.orderId, 999, { tenantId: a.tenantId })).rejects.toBeInstanceOf(
        NotFoundException
      );

      expect((await orderRow(b.orderId)).tipMinor).toBe(0);
    });

    it('does not void an item on another tenant order', async () => {
      await expect(
        orders.voidItem(b.orderId, b.orderItemId, {
          tenantId: a.tenantId,
          reason: 'greska',
          allowSent: true,
        })
      ).rejects.toBeInstanceOf(NotFoundException);

      expect((await itemRow(b.orderItemId)).voidedAt).toBeNull();
    });

    it('does not change item quantity on another tenant order', async () => {
      await expect(
        orders.updateItemQuantity(b.orderId, b.orderItemId, 99, {
          tenantId: a.tenantId,
          allowReduceSent: false,
        })
      ).rejects.toBeInstanceOf(NotFoundException);

      expect((await itemRow(b.orderItemId)).quantity).toBe(2);
    });

    it('does not count another tenant orders through their location id', async () => {
      // Found by mutation, not by reading: `countOrders` has the same predicate
      // shape as `list` and had no test at all, so deleting its tenant
      // predicate failed nothing. It is the orders half of the lesson already
      // recorded for payments below — a count feeds the pagination envelope
      // beside the list, so scoping one and not the other leaks the SIZE of
      // another tenant's book.
      await expect(
        orders.countOrders({ locationId: b.locationId, tenantId: a.tenantId })
      ).resolves.toBe(0);
      await expect(
        orders.countOrders({ locationId: b.locationId, tenantId: b.tenantId })
      ).resolves.toBe(1);
    });

    it('does not send another tenant order items to the kitchen', async () => {
      // The sixth mutator behind `ensureOrder`, and the only one that had no
      // cross-tenant test anywhere — real database or fake. It shares the code
      // path of the five above, so it was PROBABLY protected; that is inference,
      // and a bug local to this method (an early return, a second lookup before
      // ensureOrder) would have been invisible.
      await expect(
        orders.sendItemsToKitchen(b.orderId, [b.orderItemId], { tenantId: a.tenantId })
      ).rejects.toBeInstanceOf(NotFoundException);

      expect((await itemRow(b.orderItemId)).status).toBe('pending');
    });

    it('still mutates the caller own order', async () => {
      // Non-vacuity for all five above: if ensureOrder rejected everything —
      // a wrong predicate, a broken fixture — each of them would pass for the
      // wrong reason and the boundary would still be untested.
      await orders.setTip(a.orderId, 250, { tenantId: a.tenantId });
      expect((await orderRow(a.orderId)).tipMinor).toBe(250);
    });
  });

  describe('payments and cash sessions', () => {
    it('does not return another tenant payment fetched by its id', async () => {
      await expect(payments.findPayment(b.paymentId, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );
      await expect(payments.findPayment(b.paymentId, b.tenantId)).resolves.toMatchObject({
        id: b.paymentId,
      });
    });

    it('does not list another tenant payments through their location id', async () => {
      // This path had NO tenant predicate at all until this spec: the service
      // took only a location id, and the controller never read request.tenantId.
      // A caller authenticated in tenant A who knew a location id belonging to
      // tenant B read B's payments — amounts, references, statuses.
      const leaked = await payments.listPayments({
        locationId: b.locationId,
        tenantId: a.tenantId,
      });
      expect(leaked).toEqual([]);

      const own = await payments.listPayments({
        locationId: b.locationId,
        tenantId: b.tenantId,
      });
      expect(own.map((p: { id: string }) => p.id)).toEqual([b.paymentId]);
    });

    it('does not count another tenant payments through their location id', async () => {
      // The count feeds the pagination envelope beside the list. Scoping one and
      // not the other leaks the SIZE of another tenant's takings even when no
      // row is returned.
      await expect(
        payments.countPayments({ locationId: b.locationId, tenantId: a.tenantId })
      ).resolves.toBe(0);
      await expect(
        payments.countPayments({ locationId: b.locationId, tenantId: b.tenantId })
      ).resolves.toBe(1);
    });

    it('does not write a cash movement into another tenant drawer while capturing a payment', async () => {
      // A LIVE CROSS-TENANT WRITE, not a hardening measure.
      //
      // capturePayment validates that the LOCATION belongs to the tenant, then
      // hands the client-supplied cashSessionId to createCashMovement WITHOUT a
      // tenant. ensureCashSession's predicate is conditional, so with no tenant
      // it matches on id alone: a caller in tenant A who knows a cashSessionId
      // from tenant B inserts a `sale` movement into B's drawer, corrupting B's
      // expected cash — and, if B's session is already closed, stamps
      // reconciliationStaleAt on it.
      //
      // Everything else in the call is A's own, so nothing else on the path
      // revalidates.
      const before = await db
        .select()
        .from(schema.cashMovements)
        .where(eq(schema.cashMovements.cashSessionId, b.cashSessionId));

      await expect(
        payments.capturePayment({
          tenantId: a.tenantId,
          locationId: a.locationId,
          orderId: a.orderId,
          amountMinor: 1000,
          methodType: 'cash',
          cashSessionId: b.cashSessionId,
        })
      ).rejects.toBeInstanceOf(NotFoundException);

      const after = await db
        .select()
        .from(schema.cashMovements)
        .where(eq(schema.cashMovements.cashSessionId, b.cashSessionId));

      // The row is the witness. Rejecting is not enough on its own — the
      // movement insert happens inside the same transaction as the payment, so
      // the assertion has to be that nothing landed.
      expect(after).toHaveLength(before.length);

      // And B's session must not have been marked stale by A's attempt.
      const [session] = await db
        .select()
        .from(schema.cashSessions)
        .where(eq(schema.cashSessions.id, b.cashSessionId));
      expect(session.reconciliationStaleAt).toBeNull();
    });

    it('still writes a cash movement into the caller own drawer', async () => {
      // Non-vacuity for the test above: if capturePayment rejected every cash
      // session, that test would pass for the wrong reason.
      const before = await db
        .select()
        .from(schema.cashMovements)
        .where(eq(schema.cashMovements.cashSessionId, a.cashSessionId));

      await payments.capturePayment({
        tenantId: a.tenantId,
        locationId: a.locationId,
        orderId: a.orderId,
        amountMinor: 1000,
        methodType: 'cash',
        cashSessionId: a.cashSessionId,
      });

      const after = await db
        .select()
        .from(schema.cashMovements)
        .where(eq(schema.cashMovements.cashSessionId, a.cashSessionId));
      expect(after.length).toBe(before.length + 1);
    });

    /*
     * THE CASH-SESSION CHAIN.
     *
     * `ensureCashSession`'s single conditional predicate is the ENTIRE tenant
     * boundary for closeCashSession, reconcileCashSession, createCashMovement,
     * listCashMovements and countCashMovements — the movement queries
     * themselves filter on `cashSessionId` alone and nothing downstream
     * re-checks. Deleting that one line made no test in the repository fail.
     *
     * Cash is also the worst place in this schema to be wrong: these paths book
     * a drawer's variance and stamp `reconciliationStaleAt`, and
     * `cash_movements` has no tenant_id of its own to fall back on.
     */

    async function sessionRow(id: string) {
      const [row] = await db
        .select()
        .from(schema.cashSessions)
        .where(eq(schema.cashSessions.id, id));
      return row;
    }

    async function movementsFor(id: string) {
      return db
        .select()
        .from(schema.cashMovements)
        .where(eq(schema.cashMovements.cashSessionId, id));
    }

    it('does not close another tenant cash session', async () => {
      await expect(
        payments.closeCashSession(b.cashSessionId, { closingCountMinor: 12345 }, a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);

      const session = await sessionRow(b.cashSessionId);
      expect(session.status).toBe('open');
      expect(session.closingCountMinor).toBeNull();
    });

    it('does not reconcile another tenant cash session', async () => {
      // B's session has to be CLOSED first, and that is not fixture noise — it
      // is what makes the tenant predicate reachable.
      //
      // `reconcileCashSession` claims with `AND status = 'closed'`. Against an
      // OPEN session that condition rejects the row on its own, so the tenant
      // predicate is never consulted and a mutation removing it survives. The
      // first version of this test asserted the right thing for the wrong
      // reason, and the mutation is what said so.
      await payments.closeCashSession(b.cashSessionId, { closingCountMinor: 10000 }, b.tenantId);
      expect((await sessionRow(b.cashSessionId)).status).toBe('closed');

      await expect(
        payments.reconcileCashSession(b.cashSessionId, a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);

      expect((await sessionRow(b.cashSessionId)).status).toBe('closed');
    });

    it('still reconciles the caller own cash session', async () => {
      // Non-vacuity for the case above: a reconcile that rejected every session
      // would satisfy it without the tenant predicate doing anything.
      await payments.closeCashSession(a.cashSessionId, { closingCountMinor: 10000 }, a.tenantId);
      await payments.reconcileCashSession(a.cashSessionId, a.tenantId);

      expect((await sessionRow(a.cashSessionId)).status).toBe('reconciled');
    });

    it('does not write a movement into another tenant drawer directly', async () => {
      const before = await movementsFor(b.cashSessionId);

      await expect(
        payments.createCashMovement({
          cashSessionId: b.cashSessionId,
          type: 'cash_in',
          amountMinor: 500,
          tenantId: a.tenantId,
        })
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(await movementsFor(b.cashSessionId)).toHaveLength(before.length);
    });

    it('does not list or count another tenant cash movements', async () => {
      await expect(
        payments.listCashMovements(b.cashSessionId, { tenantId: a.tenantId })
      ).rejects.toBeInstanceOf(NotFoundException);

      await expect(payments.countCashMovements(b.cashSessionId, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );
    });

    it('does not count another tenant cash sessions through their location id', async () => {
      // The counterpart of the payments count already covered below: a count
      // beside a list leaks the SIZE of another tenant's shift history even
      // when no row comes back.
      await expect(
        payments.countCashSessions({ locationId: b.locationId, tenantId: a.tenantId })
      ).resolves.toBe(0);
      await expect(
        payments.countCashSessions({ locationId: b.locationId, tenantId: b.tenantId })
      ).resolves.toBe(1);
    });

    it('does not list another tenant cash sessions through their location id', async () => {
      const leaked = await payments.listCashSessions({
        locationId: b.locationId,
        tenantId: a.tenantId,
      });
      expect(leaked).toEqual([]);

      const own = await payments.listCashSessions({
        locationId: b.locationId,
        tenantId: b.tenantId,
      });
      expect(own.map((s: { id: string }) => s.id)).toEqual([b.cashSessionId]);
    });

    // `ensureOrder` (a private helper shared by capturePayment and
    // applyDiscount) took an orderId with NO tenant predicate at all — not a
    // conditional one, none — until now. Everything else in these two calls is
    // the caller's own, so the client-supplied orderId was the only cross-tenant
    // reference; nothing else on the path revalidated it.

    it('does not capture a payment against another tenant order', async () => {
      const before = await db
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.orderId, b.orderId));

      await expect(
        payments.capturePayment({
          tenantId: a.tenantId,
          locationId: a.locationId,
          orderId: b.orderId,
          amountMinor: 1000,
          methodType: 'card',
        })
      ).rejects.toBeInstanceOf(NotFoundException);

      const after = await db
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.orderId, b.orderId));
      // The row is the witness, not the rejection alone: capturePayment's
      // insert happens inside its own transaction, so nothing short of
      // checking the table proves the write never landed.
      expect(after).toHaveLength(before.length);
    });

    it('still captures a payment against the caller own order', async () => {
      // Non-vacuity for the test above: if capturePayment rejected every
      // order, that test would pass for the wrong reason.
      const before = await db
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.orderId, a.orderId));

      await payments.capturePayment({
        tenantId: a.tenantId,
        locationId: a.locationId,
        orderId: a.orderId,
        amountMinor: 1000,
        methodType: 'card',
      });

      const after = await db
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.orderId, a.orderId));
      expect(after).toHaveLength(before.length + 1);
    });

    it('does not apply a discount to another tenant order', async () => {
      await expect(
        payments.applyDiscount({
          tenantId: a.tenantId,
          orderId: b.orderId,
          name: 'Popust',
          amountMinor: 100,
        })
      ).rejects.toBeInstanceOf(NotFoundException);

      const rows = await db
        .select()
        .from(schema.discounts)
        .where(eq(schema.discounts.orderId, b.orderId));
      expect(rows).toHaveLength(0);

      const untouched = await db
        .select()
        .from(schema.orders)
        .where(eq(schema.orders.id, b.orderId));
      expect(untouched[0].totalMinor).toBe(5000);
    });

    it('still applies a discount to the caller own order', async () => {
      // Non-vacuity for the test above.
      await payments.applyDiscount({
        tenantId: a.tenantId,
        orderId: a.orderId,
        name: 'Popust',
        amountMinor: 100,
      });

      const rows = await db
        .select()
        .from(schema.discounts)
        .where(eq(schema.discounts.orderId, a.orderId));
      expect(rows).toHaveLength(1);
    });
  });

  describe('notification deliveries', () => {
    it('does not return another tenant feed even when the employee id is theirs', async () => {
      // Both halves of the predicate are needed. The employee id alone would
      // resolve B's row; the tenant id alone would resolve nothing for A. This
      // asks with A's tenant and B's employee, which is what an attacker holding
      // a leaked employee id actually has.
      const leaked = await notifications.listForEmployee(a.tenantId, b.employeeId, {});
      expect(leaked).toEqual([]);

      const own = await notifications.listForEmployee(b.tenantId, b.employeeId, {});
      expect(own.map((n: { id: string }) => n.id)).toEqual([b.notificationEventId]);
    });
  });

  describe('inventory', () => {
    it('does not return another tenant stock level for their product id', async () => {
      await expect(
        inventory.getInventoryLevel(b.inventoryProductId, a.tenantId)
      ).resolves.toBeUndefined();
      await expect(
        inventory.getInventoryLevel(b.inventoryProductId, b.tenantId)
      ).resolves.toMatchObject({ inventoryProductId: b.inventoryProductId });
    });
  });

  describe('employees', () => {
    it('does not return another tenant employee fetched by their id', async () => {
      await expect(employees.findById(b.employeeId, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );
      await expect(employees.findById(b.employeeId, b.tenantId)).resolves.toMatchObject({
        id: b.employeeId,
      });
    });
  });

  describe('kds', () => {
    /*
     * THE WORST DEFECT THIS AUDIT FOUND, and it is in the controller rather
     * than in the service.
     *
     * `KdsController` did not read `request.tenantId` at all. It took the
     * tenant from a CLIENT-SUPPLIED `x-tenant-id` header
     * (`@Headers('x-tenant-id')`), and `TenancyGuard` only compares that header
     * against the authenticated tenant WHEN IT IS PRESENT — its loop skips
     * `undefined` selectors. Omit the header and the guard passes while every
     * conditional `if (tenantId)` predicate in KdsService evaporates.
     *
     * `TenantMiddleware` does not save it: it READS the header into
     * AsyncLocalStorage and its own comment calls itself a skeleton whose
     * resolution "will be added in a later phase". Nothing populates it. And
     * `apps/kds-web` never sends it — its axios client sets only
     * `X-Client-Cookie-Capable` and `X-CSRF-Token`. So the unscoped path was
     * the SHIPPED path, not a theoretical one.
     *
     * These tests are at the service layer, where the predicate lives. The
     * controller fix is what makes the tenant arrive; the required parameter is
     * what stops it being droppable again.
     */

    it('does not return another tenant kitchen board', async () => {
      await expect(
        kds.getBoard({
          locationId: b.locationId,
          stationId: b.stationId,
          tenantId: a.tenantId,
        })
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('returns the board to its own tenant', async () => {
      // Non-vacuity: if getBoard rejected everything, the test above would pass
      // for the wrong reason.
      const board = await kds.getBoard({
        locationId: b.locationId,
        stationId: b.stationId,
        tenantId: b.tenantId,
      });
      expect(board).toBeDefined();
    });

    it('does not return another tenant expo view through their location id', async () => {
      const leaked = await kds.getExpo({ locationId: b.locationId, tenantId: a.tenantId });
      expect(leaked.orders).toEqual([]);
    });

    it('does not list another tenant kitchen stations through their location id', async () => {
      await expect(kds.listStations(b.locationId, a.tenantId)).resolves.toEqual([]);

      const own = await kds.listStations(b.locationId, b.tenantId);
      expect(own.map((s: { id: string }) => s.id)).toEqual([b.stationId]);
    });

    it('does not return another tenant station fetched by its id', async () => {
      // Rejects rather than returning undefined: a foreign id is
      // indistinguishable from a nonexistent one to the caller.
      await expect(kds.findStation(b.stationId, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );
      await expect(kds.findStation(b.stationId, b.tenantId)).resolves.toMatchObject({
        id: b.stationId,
      });
    });

    it('does not let one tenant rename another tenant station', async () => {
      // A cross-tenant WRITE. The UPDATE is keyed on the station id alone; the
      // tenant check lives in the preceding read, which is the check-then-write
      // shape this codebase forbids elsewhere.
      await expect(
        kds.updateStation(b.stationId, { name: 'Preuzeto' }, a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);

      const untouched = await kds.findStation(b.stationId, b.tenantId);
      expect(untouched.name).toBe('Stanica b');
    });

    /*
     * `claimAndRaiseCriticalCrossings` is the SLA-alert claiming UPDATE
     * (`getBoard`'s doc comment above the call site). `production_ticket_items`
     * carries no `tenant_id` of its own — the tenant reaches it one hop up,
     * through the owning `production_tickets` row — and the claiming UPDATE
     * had no predicate at all over that hop: it claimed (and alerted on) any
     * item id it was given, regardless of which tenant owned the ticket.
     *
     * `getBoard`'s own candidate list happens to already be tenant-scoped
     * today (the ticket query it reads from is), so this is not reachable
     * through the public board endpoint right now — but this codebase's rule
     * ("claim, don't check-then-write", see CLAUDE.md) is that a MUTATING
     * statement must carry its own tenant predicate rather than trust the
     * caller to have pre-filtered, exactly like `updateStation`'s UPDATE a few
     * cases above. This test exercises the private claiming method directly
     * (bypassing `getBoard`'s own pre-filtering) with tenant B's own ticket
     * item id, asked for under tenant A's id — proving the UPDATE itself
     * enforces the boundary rather than relying on an upstream filter.
     */
    it('does not let one tenant claim an SLA crossing on another tenant ticket item', async () => {
      // A dedicated KdsService with a stub notifications collaborator: the
      // claiming UPDATE early-returns when `this.notifications` is undefined
      // (see its own doc comment), so the shared `kds` instance from
      // `beforeAll` — constructed with no notifications collaborator, like
      // every other read-only case in this file — can never reach the UPDATE
      // under test.
      const raiseEvent = jest.fn().mockResolvedValue(undefined);
      const kdsWithNotifications = new KdsService(db, undefined, {
        raiseEvent,
      } as unknown as NotificationsService);

      async function seedTicketItem(tenant: SeededTenant) {
        const [ticket] = await db
          .insert(schema.productionTickets)
          .values({
            tenantId: tenant.tenantId,
            locationId: tenant.locationId,
            stationId: tenant.stationId,
            sourceOrderId: tenant.orderId,
            sourceOrderNumber: 1,
            sourceRoundId: crypto.randomUUID(),
            orderTypeSnapshot: 'dine_in',
            status: 'queued',
          })
          .returning();

        const [item] = await db
          .insert(schema.productionTicketItems)
          .values({
            productionTicketId: ticket.id,
            sourceOrderItemId: tenant.orderItemId,
            nameSnapshot: 'Test stavka',
            quantitySnapshot: 1,
            status: 'queued',
          })
          .returning();

        return item;
      }

      const itemA = await seedTicketItem(a);
      const itemB = await seedTicketItem(b);

      async function itemAlertLevel(id: string) {
        const [row] = await db
          .select({ slaAlertLevel: schema.productionTicketItems.slaAlertLevel })
          .from(schema.productionTicketItems)
          .where(eq(schema.productionTicketItems.id, id));
        return row.slaAlertLevel;
      }

      const fakeAlertParams = (item: { id: string }, tenant: SeededTenant) => ({
        tenantId: tenant.tenantId,
        locationId: tenant.locationId,
        itemId: item.id,
        orderId: tenant.orderId,
        orderNumber: 1,
        productName: 'Test stavka',
        stationCode: 'test',
        elapsedSeconds: 999,
      });

      // Tenant A asks the claiming method to claim tenant B's item — B's row
      // must stay unclaimed.
      await (kdsWithNotifications as any).claimAndRaiseCriticalCrossings(
        [{ ticketItemId: itemB.id, params: fakeAlertParams(itemB, b) }],
        a.tenantId
      );
      expect(await itemAlertLevel(itemB.id)).toBeNull();

      // Non-vacuity: the same call, for tenant B's OWN item under B's own
      // tenantId, must actually claim it — otherwise the assertion above
      // would pass even if the method claimed nothing at all, ever.
      await (kdsWithNotifications as any).claimAndRaiseCriticalCrossings(
        [{ ticketItemId: itemA.id, params: fakeAlertParams(itemA, a) }],
        a.tenantId
      );
      expect(await itemAlertLevel(itemA.id)).toBe('critical');
    });
  });

  describe('analytics filter options', () => {
    it('does not list every employee in the installation', async () => {
      // This one did not degrade to a weaker scope, it degraded to NO scope:
      // the predicate list started empty and `.where(length ? and(...) :
      // undefined)` emitted `SELECT ... FROM employees` with no WHERE clause,
      // returning every employee of every tenant by name.
      const own = await analytics.getFilterEmployees(a.tenantId);
      const ids = own.map((e: { id: string }) => e.id);

      expect(ids).toContain(a.employeeId);
      expect(ids).not.toContain(b.employeeId);
    });

    it('does not list another tenant kds stations through their location id', async () => {
      await expect(analytics.getFilterKdsStations(b.locationId, a.tenantId)).resolves.toEqual([]);

      const own = await analytics.getFilterKdsStations(b.locationId, b.tenantId);
      expect(own.map((s: { id: string }) => s.id)).toEqual([b.stationId]);
    });
  });

  describe('catalog', () => {
    /*
     * `ensureProduct` is the hinge: one predicate guards `updateProduct`,
     * `addVariant` and `assignModifierGroup`, across child tables
     * (`product_variants`, `product_modifier_groups`) that have no tenant_id of
     * their own. It had no real-database coverage at all.
     *
     * Both it and `getProductByTenant` INVERTED the predicate rather than
     * dropping it — `tenantId ? and(id, tenant) : eq(id)` — so an absent tenant
     * meant a global lookup by id rather than a narrower one.
     */

    async function productRow(id: string) {
      const [row] = await db.select().from(schema.products).where(eq(schema.products.id, id));
      return row;
    }

    it('does not return another tenant product fetched by its id', async () => {
      await expect(catalog.getProductByTenant(b.productId, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );
      await expect(catalog.getProductByTenant(b.productId, b.tenantId)).resolves.toMatchObject({
        id: b.productId,
      });
    });

    it('does not let one tenant rename another tenant product', async () => {
      await expect(
        catalog.updateProduct(b.productId, { name: 'Preuzeto' }, a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);

      expect((await productRow(b.productId)).name).toBe('Proizvod b');
    });

    it('does not let one tenant add a variant to another tenant product', async () => {
      await expect(
        catalog.addVariant(b.productId, { name: 'Veliko', priceDeltaMinor: 100 }, a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);

      const variants = await db
        .select()
        .from(schema.productVariants)
        .where(eq(schema.productVariants.productId, b.productId));
      expect(variants).toEqual([]);
    });

    it('still updates a product the tenant owns', async () => {
      // Non-vacuity for all three above: if ensureProduct rejected everything,
      // each would pass for the wrong reason.
      await catalog.updateProduct(a.productId, { name: 'Preimenovano' }, a.tenantId);
      expect((await productRow(a.productId)).name).toBe('Preimenovano');
    });
  });

  describe('analytics reports', () => {
    /*
     * These four reports drop their tenant predicate by STRING INTERPOLATION —
     * `${filters.tenantId ? sql`AND cs.tenant_id = ...` : sql``}` — so an
     * absent tenant makes the clause vanish from the query text rather than
     * fail. The existing analytics Postgres suite seeds ONE tenant, which makes
     * every predicate in it inert: deleting them changes nothing there.
     *
     * These cases seed two, so the predicates become load-bearing.
     */

    // Wide enough to contain whatever "today" is when the suite runs — the
    // cash session these assertions read is closed by the payments block above,
    // with `closedAt: new Date()`. A hardcoded single day made this pass its
    // cross-tenant half and fail its own-tenant half, which is the failure that
    // says the fixture is empty rather than the scoping working.
    const RANGE = { from: '2026-01-01', to: '2036-12-31' };

    it('does not report another tenant cash sessions in the variance report', async () => {
      // The own-tenant half is not decoration. `expect(leaked).toEqual([])`
      // alone would pass against an empty table, which is exactly what an
      // absent fixture looks like — and this report's predicate is INTERPOLATED
      // into raw SQL, so when it is skipped the clause disappears from the
      // query text rather than erroring.
      const own = await analytics.cashSessionVariance({
        locationId: b.locationId,
        tenantId: b.tenantId,
        ...RANGE,
      });
      expect(own.length).toBeGreaterThan(0);

      const leaked = await analytics.cashSessionVariance({
        locationId: b.locationId,
        tenantId: a.tenantId,
        ...RANGE,
      });
      expect(leaked).toEqual([]);
    });

    // NOT COVERED HERE: `kdsSlaBreachRate` and `kdsTicketPerformance`.
    //
    // Both need production_tickets and production_ticket_items seeded through a
    // real send-to-kitchen flow, which this fixture does not build. A test that
    // asserted only "the foreign tenant sees []" would pass against the empty
    // table it would actually be querying, and would prove nothing — the same
    // vacuity this whole suite exists to avoid. Their tenant predicates are
    // interpolated the same way `cashSessionVariance`'s is, so the shape is
    // covered here; the SLA-specific pair is left explicitly uncovered rather
    // than covered in appearance only.
  });

  describe('devices (scoped reads and the credential-auth split)', () => {
    it('does not return another tenant device through the public read', async () => {
      // `GET /devices/:id` carries no @RequirePermission, so this tenant
      // argument is the ONLY access control on that route.
      await expect(devices.findByIdPublic(b.deviceId, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );
      await expect(devices.findByIdPublic(b.deviceId, b.tenantId)).resolves.toMatchObject({
        id: b.deviceId,
      });
    });

    it('does not let one tenant revoke another tenant device', async () => {
      await expect(devices.revoke(b.deviceId, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );

      const [row] = await db.select().from(schema.devices).where(eq(schema.devices.id, b.deviceId));
      expect(row.status).toBe('active');
      expect(row.revokedAt).toBeNull();
    });

    it('does not let one tenant watch another tenant pairing code', async () => {
      // The connection wizard polls this by code id; the id travels through the browser.
      const issued = await devices.generatePairingCode({
        tenantId: b.tenantId,
        locationId: b.locationId,
        deviceType: 'site_gateway',
      });

      await expect(
        devices.getPairingCodeStatus(issued.pairingCodeId, a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        devices.getPairingCodeStatus(issued.pairingCodeId, b.tenantId)
      ).resolves.toMatchObject({ pairingCodeId: issued.pairingCodeId, redeemedAt: null });
    });

    it('reports a redeemed code with its device, and a heartbeat only once it is later', async () => {
      const issued = await devices.generatePairingCode({
        tenantId: b.tenantId,
        locationId: b.locationId,
        deviceType: 'site_gateway',
      });
      const redeemed = await devices.redeemPairingCode({ code: issued.code, name: 'Gateway B' });

      const right = await devices.getPairingCodeStatus(issued.pairingCodeId, b.tenantId);
      expect(right.device).toMatchObject({ id: redeemed.deviceId, name: 'Gateway B' });
      expect(right.heardFromSince).toBe(false);

      await new Promise((r) => setTimeout(r, 5));
      await devices.heartbeat(redeemed.deviceId, { credential: redeemed.credential });
      const after = await devices.getPairingCodeStatus(issued.pairingCodeId, b.tenantId);
      expect(after.heardFromSince).toBe(true);
    });
  });

  describe('audit', () => {
    // `GET /audit/correlation/:id` read by correlation id ALONE — no tenant
    // predicate anywhere in the query, and no `@Req()` in the controller.
    //
    // The correlation id is not a secret: `AuditMiddleware` takes it from the
    // client-supplied `x-correlation-id` header (falling back to a random uuid)
    // and echoes it back in the RESPONSE header. So it is chosen by the caller,
    // visible to the caller, and it gated audit rows carrying `before`/`after`
    // payloads.
    const SHARED_CORRELATION = 'correlation-shared-between-tenants';

    it('does not return another tenant audit rows sharing a correlation id', async () => {
      await db.insert(schema.auditLogs).values([
        {
          tenantId: a.tenantId,
          actorType: 'employee',
          action: 'test.a',
          correlationId: SHARED_CORRELATION,
        },
        {
          tenantId: b.tenantId,
          actorType: 'employee',
          action: 'test.b',
          correlationId: SHARED_CORRELATION,
        },
      ]);

      const rows = await audit.findByCorrelationId(SHARED_CORRELATION, a.tenantId);
      const actions = rows.map((r: { action: string }) => r.action);

      // Both halves matter: the caller's own row proves the query works, the
      // absence of the other proves the predicate does.
      expect(actions).toContain('test.a');
      expect(actions).not.toContain('test.b');
    });

    it('does not return another tenant audit rows for the same actor id', async () => {
      // `findByActor` has no route today, which is exactly why it is worth
      // scoping now: an unscoped read helper is a pre-built surface for
      // whoever wires it up next.
      const SHARED_ACTOR = a.employeeId;
      await db.insert(schema.auditLogs).values({
        tenantId: b.tenantId,
        actorType: 'employee',
        actorId: SHARED_ACTOR,
        action: 'actor.b',
      });
      await db.insert(schema.auditLogs).values({
        tenantId: a.tenantId,
        actorType: 'employee',
        actorId: SHARED_ACTOR,
        action: 'actor.a',
      });

      const rows = await audit.findByActor('employee', SHARED_ACTOR, a.tenantId);
      const actions = rows.map((r: { action: string }) => r.action);

      expect(actions).toContain('actor.a');
      expect(actions).not.toContain('actor.b');
    });
  });

  describe('roles', () => {
    /*
     * `RoleService` had NO real-database coverage at all before this block, and
     * four of its five methods are privilege-granting:
     *
     *   - `update` writes the `permissions` jsonb that `RbacService` reads back
     *     to decide what a user may do. Its conditional predicate was the only
     *     thing between a tenant admin and rewriting another tenant's
     *     permission set.
     *   - `assignPermission` / `revokePermission` mutate `role_permissions`,
     *     which has no tenant_id of its own — the role lookup IS the boundary.
     *   - `delete` removes a role, cascading to its permission rows.
     *
     * Every one of them was covered only by the fake-db unit spec, whose
     * `where` is `jest.fn(() => q(selectResult))` — it ignores its argument, so
     * deleting every tenant predicate in the file leaves those assertions
     * green.
     */

    it('does not return another tenant role fetched by its id', async () => {
      await expect(roles.findById(b.roleId, a.tenantId)).rejects.toBeInstanceOf(NotFoundException);
      await expect(roles.findById(b.roleId, b.tenantId)).resolves.toMatchObject({ id: b.roleId });
    });

    it('does not let one tenant rewrite another tenant permission set', async () => {
      // The highest-consequence one: `permissions` here is the blob RbacService
      // reads, so this is a privilege-grant primitive, not a rename.
      await expect(
        roles.update(
          b.roleId,
          { name: 'Preuzeta', permissions: { 'orders.void': true } },
          a.tenantId
        )
      ).rejects.toBeInstanceOf(NotFoundException);

      const untouched = await roles.findById(b.roleId, b.tenantId);
      expect(untouched.name).toBe('Uloga b');
      expect(untouched.permissions).toEqual({});
    });

    it('does not let one tenant delete another tenant role', async () => {
      await expect(roles.delete(b.roleId, a.tenantId)).rejects.toBeInstanceOf(NotFoundException);

      // The row is the witness — delete returns nothing either way.
      await expect(roles.findById(b.roleId, b.tenantId)).resolves.toMatchObject({ id: b.roleId });
    });

    it('does not let one tenant grant a permission on another tenant role', async () => {
      await expect(
        roles.assignPermission(b.roleId, 'orders.void', a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);

      const granted = await db
        .select()
        .from(schema.rolePermissions)
        .where(eq(schema.rolePermissions.roleId, b.roleId));
      expect(granted).toEqual([]);
    });

    it('does not let one tenant revoke a permission from another tenant role', async () => {
      await db
        .insert(schema.rolePermissions)
        .values({ roleId: b.roleId, permissionKey: 'orders.send' })
        .onConflictDoNothing();

      await expect(
        roles.revokePermission(b.roleId, 'orders.send', a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);

      const survivor = await db
        .select()
        .from(schema.rolePermissions)
        .where(eq(schema.rolePermissions.roleId, b.roleId));
      expect(survivor.map((r: { permissionKey: string }) => r.permissionKey)).toContain(
        'orders.send'
      );
    });

    it('still grants and revokes on a role the tenant owns', async () => {
      // Non-vacuity for all four mutators above: if the role lookup rejected
      // everything, every one of them would pass for the wrong reason.
      await roles.assignPermission(a.roleId, 'orders.send', a.tenantId);
      let own = await db
        .select()
        .from(schema.rolePermissions)
        .where(eq(schema.rolePermissions.roleId, a.roleId));
      expect(own.map((r: { permissionKey: string }) => r.permissionKey)).toContain('orders.send');

      await roles.revokePermission(a.roleId, 'orders.send', a.tenantId);
      own = await db
        .select()
        .from(schema.rolePermissions)
        .where(eq(schema.rolePermissions.roleId, a.roleId));
      expect(own.map((r: { permissionKey: string }) => r.permissionKey)).not.toContain(
        'orders.send'
      );
    });
  });

  describe('employee roles', () => {
    // `employee_roles` has no tenant_id, and neither foreign key constrains the
    // employee and the role to the same tenant. The only check is on the
    // EMPLOYEE; the role id is taken on trust.

    it('does not bind another tenant role onto an employee', async () => {
      await expect(employees.assignRole(a.employeeId, b.roleId, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );

      const bound = await db
        .select()
        .from(schema.employeeRoles)
        .where(eq(schema.employeeRoles.employeeId, a.employeeId));
      expect(bound.map((r: { roleId: string }) => r.roleId)).not.toContain(b.roleId);
    });

    it('still binds a role the tenant owns', async () => {
      // Non-vacuity: if assignRole rejected everything, the test above would
      // pass for the wrong reason.
      await employees.assignRole(a.employeeId, a.roleId, a.tenantId);

      const bound = await db
        .select()
        .from(schema.employeeRoles)
        .where(eq(schema.employeeRoles.employeeId, a.employeeId));
      expect(bound.map((r: { roleId: string }) => r.roleId)).toContain(a.roleId);
    });

    it('does not disclose another tenant role through the employee roles join', async () => {
      // The join reads `roles` without a tenant predicate, so a foreign row
      // planted by any means at all — a direct insert, a past bug — is returned
      // by name. Seed the pair the service refuses to create, and read it back.
      await db
        .insert(schema.employeeRoles)
        .values({ employeeId: a.employeeId, roleId: b.roleId })
        .onConflictDoNothing();

      const roles = await employees.getRoles(a.employeeId, a.tenantId);
      const names = roles.map((r: { roleName: string }) => r.roleName);

      expect(names).toContain('Uloga a');
      expect(names).not.toContain('Uloga b');
    });
  });

  describe('devices', () => {
    it('does not return another tenant device fetched by its id', async () => {
      await expect(devices.findById(b.deviceId, a.tenantId)).resolves.toBeUndefined();
      await expect(devices.findById(b.deviceId, b.tenantId)).resolves.toMatchObject({
        id: b.deviceId,
      });
    });
  });

  describe('areas', () => {
    // areas has NO tenant_id column — it hangs off a location. So scoping here
    // is a join to locations, not a column predicate, which is exactly why it
    // was missing: there was nothing on the row to filter on and no one added
    // the join.

    it('does not list another tenant areas through their location id', async () => {
      const leaked = await areas.findByLocation(b.locationId, a.tenantId);
      expect(leaked).toEqual([]);

      const own = await areas.findByLocation(b.locationId, b.tenantId);
      expect(own.map((r: { id: string }) => r.id)).toEqual([b.areaId]);
    });

    it('does not list every tenant areas when no location is given', async () => {
      // The unscoped branch was the worse one: `GET /areas` with no query
      // parameter returned every area of every tenant on the installation.
      const own = await areas.findAll(b.tenantId);
      const ids = own.map((r: { id: string }) => r.id);
      expect(ids).toContain(b.areaId);
      expect(ids).not.toContain(a.areaId);
    });

    it('does not return another tenant area fetched by its id', async () => {
      await expect(areas.findById(b.areaId, a.tenantId)).rejects.toBeInstanceOf(NotFoundException);
      await expect(areas.findById(b.areaId, b.tenantId)).resolves.toMatchObject({
        id: b.areaId,
      });
    });

    // The write paths on this controller were tenant-blind too, and a write
    // that crosses tenants is worse than a read that does. They are asserted
    // here rather than left to the read-path plan, because they were fixed in
    // the same change and an unasserted fix is how the next one gets undone.

    it('does not let one tenant rename another tenant area', async () => {
      await expect(areas.update(b.areaId, { name: 'Preuzeto' }, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );

      // The returned undefined is not by itself proof: assert the row.
      const untouched = await areas.findById(b.areaId, b.tenantId);
      expect(untouched.name).toBe('Area b');
    });

    it('does not let one tenant deactivate another tenant area', async () => {
      // delete() is a soft delete and returns nothing either way, so the row
      // is the only witness there is.
      await expect(areas.delete(b.areaId, a.tenantId)).rejects.toBeInstanceOf(NotFoundException);

      const survivor = await areas.findById(b.areaId, b.tenantId);
      expect(survivor.isActive).toBe(true);
    });

    it('does not let one tenant create a table inside another tenant area', async () => {
      // Placed with the areas block because it is the same defect: the area
      // lookup inside TableService.create IS the authorization check.
      await expect(
        tablesService.create({ areaId: b.areaId, number: 99 }, a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('does not let one tenant create an area inside another tenant location', async () => {
      // The location lookup inside create() IS the authorization check. Before
      // the fix it confirmed only that the location existed.
      await expect(
        areas.create(
          { locationId: b.locationId, name: 'Ubačeno', code: `intruder-${Date.now()}` },
          a.tenantId
        )
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('tables', () => {
    // `tables` reaches the tenant through areas -> locations, TWO hops, and had
    // no scoping in any method. Three independent audits converged on this file:
    // it has no tenant_id column, its controller reads a client-supplied areaId
    // and never the authenticated principal, and it was the only tenant-owned
    // service that mentioned tenantId nowhere at all.

    it('does not return another tenant table fetched by its id', async () => {
      await expect(tablesService.findById(b.tableId, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );
      await expect(tablesService.findById(b.tableId, b.tenantId)).resolves.toMatchObject({
        id: b.tableId,
      });
    });

    it('does not list another tenant tables through their area id', async () => {
      await expect(tablesService.findByArea(b.areaId, a.tenantId)).resolves.toEqual([]);

      const own = await tablesService.findByArea(b.areaId, b.tenantId);
      expect(own.map((t: { id: string }) => t.id)).toEqual([b.tableId]);
    });

    it('does not list another tenant tables by status', async () => {
      await expect(tablesService.findByStatus(b.areaId, 'available', a.tenantId)).resolves.toEqual(
        []
      );

      const own = await tablesService.findByStatus(b.areaId, 'available', b.tenantId);
      expect(own.map((t: { id: string }) => t.id)).toEqual([b.tableId]);
    });

    it('does not let one tenant flip another tenant table between free and occupied', async () => {
      // The worst of them. Table occupancy is written from the POS on every
      // seat and every clear, so this is a cross-tenant WRITE on a hot path —
      // and the route carries no @RequirePermission either, because a waiter
      // has to be able to do it.
      await expect(
        tablesService.updateStatus(b.tableId, 'occupied', a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);

      const untouched = await tablesService.findById(b.tableId, b.tenantId);
      expect(untouched.status).toBe('available');
    });

    it('does not let one tenant rename another tenant table', async () => {
      await expect(
        tablesService.update(b.tableId, { name: 'Preuzeto' }, a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);

      const untouched = await tablesService.findById(b.tableId, b.tenantId);
      expect(untouched.name).toBe('Sto b');
    });

    it('does not let one tenant deactivate another tenant table', async () => {
      await expect(tablesService.delete(b.tableId, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );

      const survivor = await tablesService.findById(b.tableId, b.tenantId);
      expect(survivor.isActive).toBe(true);
    });
  });

  describe('locations', () => {
    // `findById`, `update` and `delete` took ONLY the row id — no tenant
    // selector at all, so there was nothing for TenancyGuard's client-selector
    // check to see either. Worse than the client-supplied-tenant shape fixed
    // elsewhere: there, a mismatch at least reaches the guard and gets a 403.
    // Here it reached the database unguarded.

    it('does not return another tenant location fetched by its id', async () => {
      await expect(locations.findById(b.locationId, a.tenantId)).resolves.toBeUndefined();
      await expect(locations.findById(b.locationId, b.tenantId)).resolves.toMatchObject({
        id: b.locationId,
      });
    });

    it('does not let one tenant rename another tenant location', async () => {
      await expect(
        locations.update(b.locationId, { name: 'Preuzeta lokacija' }, a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);

      const untouched = await locations.findById(b.locationId, b.tenantId);
      expect(untouched.name).toBe('Location b');
    });

    it('does not let one tenant deactivate another tenant location', async () => {
      await expect(locations.delete(b.locationId, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );

      const survivor = await locations.findById(b.locationId, b.tenantId);
      expect(survivor.isActive).toBe(true);
    });
  });

  describe('legal entities', () => {
    // Same defect, same shape: `findById`, `update` and `delete` took only the
    // row id. A legal entity carries the tax identity a fiscal receipt is
    // issued under.

    it('does not return another tenant legal entity fetched by its id', async () => {
      await expect(legalEntities.findById(b.legalEntityId, a.tenantId)).resolves.toBeUndefined();
      await expect(legalEntities.findById(b.legalEntityId, b.tenantId)).resolves.toMatchObject({
        id: b.legalEntityId,
      });
    });

    it('does not let one tenant rename another tenant legal entity', async () => {
      await expect(
        legalEntities.update(b.legalEntityId, { name: 'Preuzeto' }, a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);

      const untouched = await legalEntities.findById(b.legalEntityId, b.tenantId);
      expect(untouched.name).toBe('LE b');
    });

    it('does not let one tenant delete another tenant legal entity', async () => {
      await expect(legalEntities.delete(b.legalEntityId, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );

      // Still there — the scoped existence check inside delete() threw
      // before reaching the (unscoped) linked-locations check or
      // the DELETE statement.
      const survivor = await legalEntities.findById(b.legalEntityId, b.tenantId);
      expect(survivor.id).toBe(b.legalEntityId);
    });
  });

  describe('shifts and roster (C2)', () => {
    // ShiftService/RosterService are covered only by hand-rolled fake-db unit
    // specs elsewhere (shift.service.spec.ts, shift-roster.service.spec.ts),
    // whose `where` mocks ignore their arguments entirely — exactly the
    // vacuous-pass trap this file's own header comment describes. These cases
    // are what make the tenant predicates in those services load-bearing.

    it('does not close another tenant shift', async () => {
      await expect(shifts.clockOut(b.shiftId, {}, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );

      const untouched = await shifts.ensureShift(b.shiftId, b.tenantId);
      expect(untouched.status).toBe('open');
      expect(untouched.clockOutAt).toBeNull();
    });

    it('still closes the caller own shift', async () => {
      // Non-vacuity for the case above: if clockOut rejected every shift, that
      // test would pass for the wrong reason.
      const closed = await shifts.clockOut(a.shiftId, {}, a.tenantId);
      expect(closed.status).toBe('closed');
    });

    it('does not return another tenant open shift through getCurrentShift', async () => {
      await expect(shifts.getCurrentShift(b.employeeId, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );
      await expect(shifts.getCurrentShift(b.employeeId, b.tenantId)).resolves.toMatchObject({
        id: b.shiftId,
      });
    });

    it('does not list another tenant shifts through their location id', async () => {
      const leaked = await shifts.listShifts({ tenantId: a.tenantId, locationId: b.locationId });
      expect(leaked).toEqual([]);

      const own = await shifts.listShifts({ tenantId: b.tenantId, locationId: b.locationId });
      expect(own.map((s: { id: string }) => s.id)).toEqual([b.shiftId]);
    });

    it('does not count another tenant shifts through their location id', async () => {
      // The count feeds the pagination envelope beside the list — scoping one
      // and not the other leaks the SIZE of another tenant's roster.
      await expect(
        shifts.countShifts({ tenantId: a.tenantId, locationId: b.locationId })
      ).resolves.toBe(0);
      await expect(
        shifts.countShifts({ tenantId: b.tenantId, locationId: b.locationId })
      ).resolves.toBe(1);
    });

    it('does not let one tenant cancel another tenant roster entry', async () => {
      await expect(roster.cancelEntry(b.rosterEntryId, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );

      const rows = await db
        .select()
        .from(schema.shiftRosterEntries)
        .where(eq(schema.shiftRosterEntries.id, b.rosterEntryId));
      expect(rows[0].status).toBe('scheduled');
    });

    it('still cancels the caller own roster entry', async () => {
      // Non-vacuity for the case above.
      const cancelled = await roster.cancelEntry(a.rosterEntryId, a.tenantId);
      expect(cancelled.status).toBe('cancelled');
    });

    it('does not list another tenant roster entries through their location id', async () => {
      const leaked = await roster.listEntries({ tenantId: a.tenantId, locationId: b.locationId });
      expect(leaked).toEqual([]);

      const own = await roster.listEntries({ tenantId: b.tenantId, locationId: b.locationId });
      expect(own.map((r: { id: string }) => r.id)).toEqual([b.rosterEntryId]);
    });

    it('does not let one tenant create a roster entry against another tenant employee', async () => {
      await expect(
        roster.createEntry({
          tenantId: a.tenantId,
          locationId: a.locationId,
          employeeId: b.employeeId,
          scheduledStart: new Date('2026-02-01T08:00:00Z'),
          scheduledEnd: new Date('2026-02-01T16:00:00Z'),
        })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('does not open a shift for another tenant employee', async () => {
      await expect(
        shifts.clockIn({ tenantId: a.tenantId, locationId: a.locationId, employeeId: b.employeeId })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('does not report another tenant cash sessions for a shift it does not own', async () => {
      // ensureShift (tenant-scoped) is both the authorization AND the source
      // of locationId/clockInAt/clockOutAt for the overlap join — a foreign
      // shift id must 404 before any cash_sessions row is touched.
      await expect(
        shiftReporting.findOverlappingCashSessions(b.shiftId, a.tenantId)
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('still reports the caller own overlapping cash sessions', async () => {
      // Non-vacuity: b's own cash session (opened at seed time) overlaps b's
      // own still-open shift window.
      const own = await shiftReporting.findOverlappingCashSessions(b.shiftId, b.tenantId);
      expect(own.map((s: { id: string }) => s.id)).toContain(b.cashSessionId);
    });

    /*
     * SELF-SERVICE OWNERSHIP, WITHIN ONE TENANT — a different boundary than
     * everything above. `clockOut`'s `requestingEmployeeId` predicate is what
     * stops one employee closing a COLLEAGUE's shift (same tenant, same
     * location) through the self-service `/shifts/:id/clock-out` route,
     * where `force-close` intentionally allows it under a different
     * permission. Covered here because it is a real query predicate — the
     * fake-db unit spec's cross-employee case only proves the control-flow
     * branch runs, not that the WHERE clause itself filters on employee_id.
     */
    it('does not let one employee close a colleague shift through the self-service route', async () => {
      const [colleague] = await db
        .insert(schema.employees)
        .values({
          tenantId: a.tenantId,
          locationId: a.locationId,
          firstName: 'Kolega',
          lastName: 'A',
          email: `colleague-${Date.now()}@example.test`,
          employeeCode: `colleague-${Date.now()}`,
        })
        .returning();
      const [colleagueShift] = await db
        .insert(schema.shifts)
        .values({
          tenantId: a.tenantId,
          locationId: a.locationId,
          employeeId: colleague.id,
          status: 'open',
        })
        .returning();

      await expect(
        shifts.clockOut(colleagueShift.id, { requestingEmployeeId: a.employeeId }, a.tenantId)
      ).rejects.toBeInstanceOf(ForbiddenException);

      const [untouched] = await db
        .select()
        .from(schema.shifts)
        .where(eq(schema.shifts.id, colleagueShift.id));
      expect(untouched.status).toBe('open');

      // Non-vacuity: the colleague closing their OWN shift must still work —
      // otherwise the rejection above would hold even if the predicate did
      // nothing at all (requestingEmployeeId simply never matching anyone).
      const closed = await shifts.clockOut(
        colleagueShift.id,
        { requestingEmployeeId: colleague.id },
        a.tenantId
      );
      expect(closed.status).toBe('closed');
    });

    /*
     * A DIFFERENT LOCATION, SAME TENANT — the boundary
     * findOverlappingCashSessions's own location predicate exists for
     * (Task 3 Step 5's second mutator: tenant and location are two
     * independent scoping bugs, so one fixture per bug). ensureShift already
     * proves the tenant boundary above; this proves a tenant's OWN till at a
     * DIFFERENT location does not bleed into a shift's cash-session report.
     */
    it('does not report a same-tenant cash session from a different location', async () => {
      const [otherLocation] = await db
        .insert(schema.locations)
        .values({
          tenantId: a.tenantId,
          legalEntityId: a.legalEntityId,
          name: 'Other location A',
          code: `other-loc-${Date.now()}`,
        })
        .returning();
      // openedAt explicitly well before the fixture's shift/session rows
      // and closedAt left null (still open) so this session structurally
      // OVERLAPS a's shift window on time alone — the only thing that can
      // exclude it is the location predicate, which is exactly what this
      // test exists to prove.
      const [otherSession] = await db
        .insert(schema.cashSessions)
        .values({
          tenantId: a.tenantId,
          locationId: otherLocation.id,
          openingFloatMinor: 5000,
          openedAt: new Date('2020-01-01T00:00:00Z'),
        })
        .returning();

      const own = await shiftReporting.findOverlappingCashSessions(a.shiftId, a.tenantId);
      expect(own.map((s: { id: string }) => s.id)).not.toContain(otherSession.id);
    });
  });
});
