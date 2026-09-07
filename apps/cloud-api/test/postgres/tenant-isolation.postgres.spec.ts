import { NotFoundException } from '@nestjs/common';
import * as schema from '../../src/database/schema';
import { EmployeeService } from '../../src/modules/auth/employee.service';
import { DeviceService } from '../../src/modules/devices/device.service';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { NotificationsService } from '../../src/modules/notifications/notifications.service';
import { OrderService } from '../../src/modules/orders/order.service';
import { PaymentService } from '../../src/modules/payments/payment.service';
import { AreaService } from '../../src/modules/tenant/area.service';
import { TableService } from '../../src/modules/tenant/table.service';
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
  let areas: AreaService;
  let tablesService: TableService;

  interface SeededTenant {
    tenantId: string;
    locationId: string;
    employeeId: string;
    areaId: string;
    tableId: string;
    orderId: string;
    paymentId: string;
    cashSessionId: string;
    deviceId: string;
    inventoryProductId: string;
    notificationEventId: string;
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
    });

    return {
      tenantId: tenant.id,
      locationId: location.id,
      employeeId: employee.id,
      areaId: area.id,
      tableId: table.id,
      orderId: order.id,
      paymentId: payment.id,
      cashSessionId: cashSession.id,
      deviceId: device.id,
      inventoryProductId: inventoryProduct.id,
      notificationEventId: notificationEvent.id,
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
    employees = new EmployeeService(db, undefined as never);
    devices = new DeviceService(db);
    areas = new AreaService(db);
    tablesService = new TableService(db);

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
      await expect(areas.findById(b.areaId, a.tenantId)).resolves.toBeUndefined();
      await expect(areas.findById(b.areaId, b.tenantId)).resolves.toMatchObject({
        id: b.areaId,
      });
    });

    // The write paths on this controller were tenant-blind too, and a write
    // that crosses tenants is worse than a read that does. They are asserted
    // here rather than left to the read-path plan, because they were fixed in
    // the same change and an unasserted fix is how the next one gets undone.

    it('does not let one tenant rename another tenant area', async () => {
      await expect(
        areas.update(b.areaId, { name: 'Preuzeto' }, a.tenantId)
      ).resolves.toBeUndefined();

      // The returned undefined is not by itself proof: assert the row.
      const untouched = await areas.findById(b.areaId, b.tenantId);
      expect(untouched.name).toBe('Area b');
    });

    it('does not let one tenant deactivate another tenant area', async () => {
      // delete() is a soft delete and returns nothing either way, so the row
      // is the only witness there is.
      await areas.delete(b.areaId, a.tenantId);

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
      await expect(tablesService.findById(b.tableId, a.tenantId)).resolves.toBeUndefined();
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
      ).resolves.toBeUndefined();

      const untouched = await tablesService.findById(b.tableId, b.tenantId);
      expect(untouched.status).toBe('available');
    });

    it('does not let one tenant rename another tenant table', async () => {
      await expect(
        tablesService.update(b.tableId, { name: 'Preuzeto' }, a.tenantId)
      ).resolves.toBeUndefined();

      const untouched = await tablesService.findById(b.tableId, b.tenantId);
      expect(untouched.name).toBe('Sto b');
    });

    it('does not let one tenant deactivate another tenant table', async () => {
      await tablesService.delete(b.tableId, a.tenantId);

      const survivor = await tablesService.findById(b.tableId, b.tenantId);
      expect(survivor.isActive).toBe(true);
    });
  });
});
