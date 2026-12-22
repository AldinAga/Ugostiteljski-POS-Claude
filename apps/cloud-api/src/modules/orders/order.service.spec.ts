import { OrderService } from './order.service';
import * as itemBalances from './item-balances';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import * as schema from '../../database/schema';
import { KdsEventsService } from '../kds/kds-events.service';

type Row = Record<string, any>;

function makeInsertReturning(rows: Row[]) {
  return { values: jest.fn(() => ({ returning: jest.fn().mockResolvedValue(rows) })) };
}

function makeInsertVoid() {
  return { values: jest.fn().mockResolvedValue(undefined) };
}

// Thenable + chainable query result: awaiting it resolves to `rows`, and it
// also supports .limit()/.orderBy()/.offset()/.for() chains used by drizzle
// builders (`.for('update')` = SELECT … FOR UPDATE, see
// OrderService.sendItemsToKitchen — a no-op here, since a single-threaded mock
// has nothing to lock against; the real locking behaviour is covered by
// order-send-to-kitchen-concurrency.e2e-spec.ts).
function q(rows: Row[]) {
  const promise = Promise.resolve(rows);
  const result: any = {
    limit: jest.fn(() => q(rows)),
    offset: jest.fn(() => q(rows)),
    orderBy: jest.fn(() => q(rows)),
    for: jest.fn(() => q(rows)),
    then: promise.then.bind(promise),
    catch: promise.catch.bind(promise),
  };
  return result;
}

// `select().from(table).where(...)` returning rows based on the table.
function makeSelect(tableRows: (table: any) => Row[]) {
  return jest.fn(() => ({
    from: jest.fn((table: any) => ({
      where: jest.fn(() => q(tableRows(table))),
    })),
  }));
}

/**
 * What an UPDATE … RETURNING on `orders` gives back. The item-change paths claim the
 * row with `orderIsOpen()` (status NOT IN closed/voided/cancelled), which this harness
 * cannot parse — so it evaluates that predicate against the fixture row instead of
 * returning a row unconditionally (which would make every claim succeed and every
 * "refuses on a closed order" test pass vacuously). Read at call time, so a test may
 * change `orderRow.status` after building the tx.
 */
function claimedOrderRows(orderRow: Row): Row[] {
  return ['closed', 'voided', 'cancelled'].includes(orderRow.status) ? [] : [{ ...orderRow }];
}

function makeTx(overrides: Partial<any> = {}) {
  const liveItems: Row[] = [];
  const orderRow: Row = {
    id: 'order-1',
    tenantId: 't1',
    locationId: 'loc-1',
    tableId: 'table-1',
    orderNumber: 1,
    type: 'dine_in',
    status: 'open',
    revision: 1,
    subtotalMinor: 0,
    taxMinor: 0,
    discountMinor: 0,
    tipMinor: 0,
    totalMinor: 0,
    paidMinor: 0,
    businessDate: '2026-08-11',
    openedAt: new Date(),
  };

  const base: any = {
    insert: jest.fn((table: any) =>
      table === schema.orderStatusHistory || table === schema.orderItemModifiers
        ? makeInsertVoid()
        : makeInsertReturning([orderRow])
    ),
    update: jest.fn((table: any) => ({
      set: jest.fn(() => ({
        where: jest.fn(() => ({
          returning: jest.fn().mockImplementation(async (projection?: unknown) =>
            table === schema.orders
              ? // changeStatus claims `WHERE status = <validated status>` and projects `{ id }`; this
                // harness cannot evaluate that predicate (the real one runs in
                // test/postgres/close-requires-payment.postgres.spec.ts), so it matches.
                projection
                ? [{ id: 'order-1' }]
                : claimedOrderRows(orderRow)
              : [{ id: 'order-1' }]
          ),
          then: (resolve: any) => resolve(undefined),
        })),
      })),
    })),
    select: makeSelect((table: any) =>
      table === schema.orders
        ? [orderRow]
        : // The order's location has one area: releasing a table is scoped through area → location.
          table === schema.areas
          ? [{ id: 'area-1' }]
          : table === schema.orderItems
            ? liveItems
            : []
    ),
    // What `select().from(orderItems)` returns. Empty by default (as before); the close tests push
    // one line, because closing a total-0 bill needs a live line (see OrderService.changeStatus).
    liveItems,
    query: {
      products: { findFirst: jest.fn() },
      productVariants: { findFirst: jest.fn() },
      locations: { findFirst: jest.fn().mockResolvedValue({ id: 'loc-1', tenantId: 't1' }) },
      tables: {
        findFirst: jest.fn().mockResolvedValue({ id: 'table-1', area: { locationId: 'loc-1' } }),
      },
    },
    orderRow,
    ...overrides,
  };
  return base;
}

function makeDb(tx: any = makeTx()) {
  return {
    insert: jest.fn(),
    update: jest.fn(),
    select: jest.fn(),
    transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
    query: {
      products: { findFirst: jest.fn() },
      productVariants: { findFirst: jest.fn() },
      locations: { findFirst: jest.fn() },
      tables: { findFirst: jest.fn() },
    },
  };
}

describe('OrderService', () => {
  let db: any;
  let service: OrderService;

  // The harness cannot evaluate the joined allocation sum (split by items). That SQL, and every
  // refusal built on it, runs against real Postgres in test/postgres/split-by-items.postgres.spec.ts.
  let allocatedSpy: jest.SpyInstance;
  let overAllocatedSpy: jest.SpyInstance;
  beforeEach(() => {
    allocatedSpy = jest.spyOn(itemBalances, 'itemAllocatedMinor').mockResolvedValue(0);
    overAllocatedSpy = jest.spyOn(itemBalances, 'assertLineStaysCovered').mockResolvedValue();
  });
  afterEach(() => {
    allocatedSpy.mockRestore();
    overAllocatedSpy.mockRestore();
  });

  describe('findById (public read)', () => {
    beforeEach(() => {
      db = makeDb();
      service = new OrderService(db);
    });

    it('baca NotFoundException kad narudžba ne postoji', async () => {
      db.select.mockReturnValue({
        from: jest.fn(() => ({ where: jest.fn(() => q([])) })),
      });
      await expect(service.findById('nema', 't1')).rejects.toBeInstanceOf(NotFoundException);
    });

    // NAMERNO NEMA testa "ne vraća narudžbu drugog tenanta" ovde.
    //
    // Postojao je, i bio je vakuozan: mock iznad vraća `q([])` bez obzira na
    // predikat, pa je bio identičan testu neposredno iznad njega — razlikovao
    // se samo po argumentima. Prolazio je i sa obrisanim tenant predikatom, a
    // ime mu je tvrdilo suprotno. Test koji tvrdi pokrivenost koju nema gori je
    // od nepostojećeg: proizvodi lažno poverenje.
    //
    // Pravu proveru radi `test/postgres/tenant-isolation.postgres.spec.ts`
    // ("does not return another tenant order fetched by its id"), nad pravim
    // SQL-om koji `WHERE` ne može da ignoriše, i mutaciono je dokazana.
  });

  describe('setTip', () => {
    beforeEach(() => {
      db = makeDb();
      service = new OrderService(db);
    });

    it('odbija negativnu ili neceo napojnicu', async () => {
      await expect(service.setTip('order-1', -5, { tenantId: 't1' })).rejects.toBeInstanceOf(
        BadRequestException
      );
      await expect(service.setTip('order-1', 12.5, { tenantId: 't1' })).rejects.toBeInstanceOf(
        BadRequestException
      );
    });

    it('radi unutar transakcije i uvećava reviziju', async () => {
      const tx = makeTx();
      db = makeDb(tx);
      service = new OrderService(db);
      await service.setTip('order-1', 200, { tenantId: 't1' });
      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(tx.update).toHaveBeenCalledWith(schema.orders);
    });
  });

  describe('create', () => {
    it('kreira narudžbu atomski: broj, istorija i zauzimanje stola', async () => {
      const tx = makeTx();
      tx.insert = jest.fn((table: any) =>
        table === schema.orders
          ? makeInsertReturning([{ ...tx.orderRow, status: 'open', orderNumber: 1 }])
          : makeInsertVoid()
      );
      db = makeDb(tx);
      service = new OrderService(db);

      const order = await service.create({
        tenantId: 't1',
        locationId: 'loc-1',
        tableId: 'table-1',
      });

      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(order.status).toBe('open');
      expect(order.orderNumber).toBe(1);
      expect(tx.insert).toHaveBeenCalledTimes(2); // narudžba + istorija
      expect(tx.update).toHaveBeenCalledWith(schema.tables); // sto → occupied
    });

    it('odbija lokaciju koja ne pripada tenantu', async () => {
      const tx = makeTx();
      tx.query.locations.findFirst.mockResolvedValue(undefined);
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(
        service.create({ tenantId: 't1', locationId: 'loc-outside' })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('odbija sto koji ne pripada lokaciji', async () => {
      const tx = makeTx();
      tx.query.tables.findFirst.mockResolvedValue({
        id: 'table-9',
        area: { locationId: 'other-loc' },
      });
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(
        service.create({ tenantId: 't1', locationId: 'loc-1', tableId: 'table-9' })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('ponavlja generisanje broja kada dodje do unique violation', async () => {
      const tx = makeTx();
      tx.insert = jest.fn((table: any) =>
        table === schema.orders
          ? makeInsertReturning([{ ...tx.orderRow, status: 'open', orderNumber: 1 }])
          : makeInsertVoid()
      );
      db = makeDb(tx);
      let calls = 0;
      db.transaction.mockImplementation(async (cb: any) => {
        calls++;
        if (calls === 1) throw { code: '23505' }; // konkurentan kasir uzeo isti broj
        return cb(tx);
      });
      service = new OrderService(db);

      const order = await service.create({ tenantId: 't1', locationId: 'loc-1' });
      expect(order.orderNumber).toBe(1);
      expect(db.transaction).toHaveBeenCalledTimes(2);
    });
  });

  describe('addItem', () => {
    it('radi unutar transakcije, dodaje stavku i prebrojava total', async () => {
      const tx = makeTx();
      tx.insert = jest.fn((table: any) =>
        table === schema.orderItemModifiers ? makeInsertVoid() : makeInsertReturning([])
      );
      db = makeDb(tx);
      service = new OrderService(db);

      const result = await service.addItem(
        'order-1',
        {
          productName: 'Pizza',
          quantity: 2,
          unitPriceMinor: 500,
          taxRateBps: 1000,
        },
        { tenantId: 't1', priceSource: 'caller' }
      );
      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(result.items).toEqual([]);
    });

    it('odbija proizvod koji ne pripada tenantu narudžbe', async () => {
      const tx = makeTx();
      tx.query.products.findFirst.mockResolvedValue(undefined); // nije iz t1
      db = makeDb(tx);
      service = new OrderService(db);

      await expect(
        service.addItem(
          'order-1',
          {
            productId: 'p-outside',
            productName: 'X',
            quantity: 1,
            unitPriceMinor: 100,
          },
          { tenantId: 't1', priceSource: 'caller' }
        )
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('baca ConflictException kada je narudžba zastarela (expectedRevision)', async () => {
      const tx = makeTx();
      tx.orderRow.revision = 5;
      tx.select = makeSelect((table: any) => (table === schema.orders ? [tx.orderRow] : []));
      db = makeDb(tx);
      service = new OrderService(db);

      await expect(
        service.addItem(
          'order-1',
          { productName: 'X', quantity: 1, unitPriceMinor: 100 },
          { tenantId: 't1', expectedRevision: 6, priceSource: 'caller' }
        )
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('refuses a client-supplied item id that already belongs to another order (409, no replay)', async () => {
      const tx = makeTx();
      tx.select = makeSelect((table: any) =>
        table === schema.orders
          ? [tx.orderRow]
          : table === schema.orderItems
            ? [{ id: 'client-item-1', orderId: 'someone-elses-order' }]
            : []
      );
      db = makeDb(tx);
      service = new OrderService(db);

      await expect(
        service.addItem(
          'order-1',
          { id: 'client-item-1', productName: 'Pizza', quantity: 1, unitPriceMinor: 500 },
          { tenantId: 't1', priceSource: 'caller' }
        )
      ).rejects.toThrow(ConflictException);
    });

    it('is idempotent on a client-supplied id (Phase 2 offline slice 2): a redelivered add-item with an id that already exists is a no-op, even if the order has since closed', async () => {
      const tx = makeTx();
      tx.orderRow.status = 'closed'; // simulates the order having moved on since the first delivery
      tx.select = makeSelect((table: any) =>
        table === schema.orders
          ? [tx.orderRow]
          : table === schema.orderItems
            ? [{ id: 'client-item-1', orderId: 'order-1' }]
            : []
      );
      db = makeDb(tx);
      service = new OrderService(db);

      const result = await service.addItem(
        'order-1',
        {
          id: 'client-item-1',
          productName: 'Pizza',
          quantity: 1,
          unitPriceMinor: 500,
        },
        { tenantId: 't1', priceSource: 'caller' }
      );

      // No new item row inserted, no BadRequestException for the closed order -- the dedup
      // check short-circuits before the status guard, exactly like OrderService.create's own
      // id-based idempotency for order.created.offline redeliveries. `result` reflects the
      // existing state read back via getOrderDetail (the mock's fixed orderItems fixture),
      // not a fresh insert.
      expect(tx.insert).not.toHaveBeenCalledWith(schema.orderItems);
      expect(result.items).toEqual([{ id: 'client-item-1', orderId: 'order-1', modifiers: [] }]);
    });

    it('falls back to the product catalog kitchenStation when the caller never sends one -- no client (pos-web, guest-web) actually does', async () => {
      const tx = makeTx();
      tx.query.products.findFirst.mockResolvedValue({
        id: 'p-1',
        tenantId: 't1',
        kitchenStation: 'Kitchen',
      });
      let insertedOrderItem: Row | undefined;
      tx.insert = jest.fn((table: any) => {
        if (table === schema.orderItems) {
          return {
            values: jest.fn((values: Row) => {
              insertedOrderItem = values;
              return Promise.resolve(undefined);
            }),
          };
        }
        return table === schema.orderItemModifiers ? makeInsertVoid() : makeInsertReturning([]);
      });
      db = makeDb(tx);
      service = new OrderService(db);

      await service.addItem(
        'order-1',
        { productId: 'p-1', productName: 'Ćevapi (10)', quantity: 1, unitPriceMinor: 690 },
        { tenantId: 't1', priceSource: 'caller' }
        // Deliberately NOT passing kitchenStation, matching every real caller.
      );

      expect(insertedOrderItem?.kitchenStation).toBe('Kitchen');
    });

    it('an explicit client-supplied kitchenStation still wins over the catalog default', async () => {
      const tx = makeTx();
      tx.query.products.findFirst.mockResolvedValue({
        id: 'p-1',
        tenantId: 't1',
        kitchenStation: 'Kitchen',
      });
      let insertedOrderItem: Row | undefined;
      tx.insert = jest.fn((table: any) => {
        if (table === schema.orderItems) {
          return {
            values: jest.fn((values: Row) => {
              insertedOrderItem = values;
              return Promise.resolve(undefined);
            }),
          };
        }
        return table === schema.orderItemModifiers ? makeInsertVoid() : makeInsertReturning([]);
      });
      db = makeDb(tx);
      service = new OrderService(db);

      await service.addItem(
        'order-1',
        {
          productId: 'p-1',
          productName: 'Ćevapi (10)',
          quantity: 1,
          unitPriceMinor: 690,
          kitchenStation: 'Grill',
        },
        { tenantId: 't1', priceSource: 'caller' }
      );

      expect(insertedOrderItem?.kitchenStation).toBe('Grill');
    });
  });

  // Server-side pricing. Before this, addItem stored whatever unitPriceMinor / modifier
  // priceDeltaMinor the client sent — and the public QR guest menu is one of those clients, so a
  // guest could order a pizza for 1 para by editing the request. With priceSource 'catalog' the
  // price, product name and modifier price/name come from the database; the client's numbers are
  // ignored. 'caller' is kept only for trusted integrations (Wolt/Glovo) whose platform price is
  // what the customer actually paid.
  describe('addItem — server-side pricing (priceSource)', () => {
    const PRODUCT = {
      id: 'p-1',
      tenantId: 't1',
      name: 'Pica',
      basePriceMinor: 850,
      kitchenStation: null,
    };

    function capturingTx(
      opts: { modifierGroupsOfProduct?: Row[]; groupRows?: Row[]; modifierRows?: Row[] } = {}
    ) {
      const tx = makeTx();
      const captured: { item?: Row; modifiers?: Row[] } = {};
      tx.insert = jest.fn((table: any) => {
        if (table === schema.orderItems) {
          return {
            values: jest.fn((values: Row) => {
              captured.item = values;
              return Promise.resolve(undefined);
            }),
          };
        }
        if (table === schema.orderItemModifiers) {
          return {
            values: jest.fn((values: Row[]) => {
              captured.modifiers = values;
              return Promise.resolve(undefined);
            }),
          };
        }
        return makeInsertReturning([]);
      });
      tx.select = makeSelect((table: any) => {
        if (table === schema.orders) return [tx.orderRow];
        if (table === schema.productModifierGroups) return opts.modifierGroupsOfProduct ?? [];
        if (table === schema.modifierGroups) return opts.groupRows ?? [];
        if (table === schema.modifiers) return opts.modifierRows ?? [];
        return [];
      });
      tx.query.products.findFirst.mockResolvedValue(PRODUCT);
      return { tx, captured };
    }

    it("'catalog' ignores the client's unit price and product name and stores the catalog's", async () => {
      const { tx, captured } = capturingTx();
      service = new OrderService(makeDb(tx));

      await service.addItem(
        'order-1',
        { productId: 'p-1', productName: 'Pica za 1 dinar', quantity: 2, unitPriceMinor: 1 },
        { tenantId: 't1', priceSource: 'catalog', discountAllowed: false }
      );

      expect(captured.item?.unitPriceMinor).toBe(850);
      expect(captured.item?.productName).toBe('Pica');
      expect(captured.item?.lineTotalMinor).toBe(1700);
    });

    it("'catalog' adds the variant's price delta to the base price", async () => {
      const { tx, captured } = capturingTx();
      tx.query.productVariants.findFirst.mockResolvedValue({
        id: 'v-1',
        productId: 'p-1',
        name: 'Velika',
        priceDeltaMinor: 200,
      });
      service = new OrderService(makeDb(tx));

      await service.addItem(
        'order-1',
        { productId: 'p-1', variantId: 'v-1', productName: 'x', quantity: 1, unitPriceMinor: 1 },
        { tenantId: 't1', priceSource: 'catalog', discountAllowed: false }
      );

      expect(captured.item?.unitPriceMinor).toBe(1050);
      expect(captured.item?.variantName).toBe('Velika');
    });

    it("'catalog' rejects a deactivated variant", async () => {
      const { tx } = capturingTx();
      tx.query.productVariants.findFirst.mockResolvedValue({
        id: 'v-1',
        productId: 'p-1',
        name: 'Velika',
        priceDeltaMinor: 200,
        isActive: false,
      });
      service = new OrderService(makeDb(tx));

      await expect(
        service.addItem(
          'order-1',
          { productId: 'p-1', variantId: 'v-1', productName: 'x', quantity: 1, unitPriceMinor: 1 },
          { tenantId: 't1', priceSource: 'catalog', discountAllowed: false }
        )
      ).rejects.toThrow(/Varijanta nije aktivna/);
    });

    it("'catalog' does not store a client-supplied variant name when there is no variant", async () => {
      const { tx, captured } = capturingTx();
      service = new OrderService(makeDb(tx));

      await service.addItem(
        'order-1',
        {
          productId: 'p-1',
          productName: 'Pica',
          variantName: 'GRATIS',
          quantity: 1,
          unitPriceMinor: 850,
        },
        { tenantId: 't1', priceSource: 'catalog', discountAllowed: false }
      );

      expect(captured.item?.variantName).toBeUndefined();
      expect(captured.item?.productName).toBe('Pica'); // the item was stored — the assertion above is not vacuous
    });

    it("'catalog' rejects an item that is not a catalog product (no productId)", async () => {
      const { tx } = capturingTx();
      service = new OrderService(makeDb(tx));

      await expect(
        service.addItem(
          'order-1',
          { productName: 'Bilo šta', quantity: 1, unitPriceMinor: 1 },
          { tenantId: 't1', priceSource: 'catalog', discountAllowed: false }
        )
      ).rejects.toThrow(/iz kataloga/);
    });

    it("'catalog' rejects a deactivated product", async () => {
      const { tx } = capturingTx();
      tx.query.products.findFirst.mockResolvedValue({ ...PRODUCT, isActive: false });
      service = new OrderService(makeDb(tx));

      await expect(
        service.addItem(
          'order-1',
          { productId: 'p-1', productName: 'Pica', quantity: 1, unitPriceMinor: 850 },
          { tenantId: 't1', priceSource: 'catalog', discountAllowed: false }
        )
      ).rejects.toThrow(/nije aktivan/);
    });

    it("'catalog' takes a modifier's price, name and group from the database, not the client", async () => {
      const { tx, captured } = capturingTx({
        modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-extras' }],
        groupRows: [
          {
            id: 'g-extras',
            name: 'Dodaci',
            minSelect: 0,
            maxSelect: 3,
            isRequired: false,
            isActive: true,
          },
        ],
        modifierRows: [
          {
            id: 'm-cheese',
            groupId: 'g-extras',
            name: 'Extra kačkavalj',
            priceDeltaMinor: 150,
            isActive: true,
          },
        ],
      });
      service = new OrderService(makeDb(tx));

      await service.addItem(
        'order-1',
        {
          productId: 'p-1',
          productName: 'Pica',
          quantity: 1,
          unitPriceMinor: 850,
          modifiers: [
            { modifierId: 'm-cheese', groupId: 'g-other', name: 'Besplatno', priceDeltaMinor: 0 },
          ],
        },
        { tenantId: 't1', priceSource: 'catalog', discountAllowed: false }
      );

      expect(captured.modifiers).toEqual([
        expect.objectContaining({
          modifierId: 'm-cheese',
          groupId: 'g-extras',
          name: 'Extra kačkavalj',
          priceDeltaMinor: 150,
          quantity: 1,
        }),
      ]);
      expect(captured.item?.lineTotalMinor).toBe(1000);
    });

    it("'catalog' rejects a modifier whose negative delta would push the line price negative", async () => {
      const { tx } = capturingTx({
        modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-extras' }],
        groupRows: [
          {
            id: 'g-extras',
            name: 'Dodaci',
            minSelect: 0,
            maxSelect: 3,
            isRequired: false,
            isActive: true,
          },
        ],
        modifierRows: [
          {
            id: 'm-nosir',
            groupId: 'g-extras',
            name: 'Bez sira',
            priceDeltaMinor: -5000,
            isActive: true,
          },
        ],
      });
      service = new OrderService(makeDb(tx));

      await expect(
        service.addItem(
          'order-1',
          {
            productId: 'p-1',
            productName: 'Pica',
            quantity: 1,
            unitPriceMinor: 3000,
            modifiers: [{ modifierId: 'm-nosir', name: 'Bez sira', priceDeltaMinor: -5000 }],
          },
          { tenantId: 't1', priceSource: 'catalog', discountAllowed: false }
        )
      ).rejects.toThrow(/Cena stavke ne može biti negativna/);
    });

    it("'catalog' accepts a negative modifier delta that keeps the line price at or above zero", async () => {
      const { tx, captured } = capturingTx({
        modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-extras' }],
        groupRows: [
          {
            id: 'g-extras',
            name: 'Dodaci',
            minSelect: 0,
            maxSelect: 3,
            isRequired: false,
            isActive: true,
          },
        ],
        modifierRows: [
          {
            id: 'm-nosir',
            groupId: 'g-extras',
            name: 'Bez sira',
            priceDeltaMinor: -500,
            isActive: true,
          },
        ],
      });
      service = new OrderService(makeDb(tx));

      // PRODUCT.basePriceMinor is 850 (see capturingTx's fixed PRODUCT above) -- priceSource
      // 'catalog' ignores the client's unitPriceMinor entirely, so the guard is exercised
      // against 850 + (-500) = 350, still >= 0.
      await service.addItem(
        'order-1',
        {
          productId: 'p-1',
          productName: 'Pica',
          quantity: 1,
          unitPriceMinor: 8000,
          modifiers: [{ modifierId: 'm-nosir', name: 'Bez sira', priceDeltaMinor: -500 }],
        },
        { tenantId: 't1', priceSource: 'catalog', discountAllowed: false }
      );

      expect(captured.modifiers).toEqual([
        expect.objectContaining({ modifierId: 'm-nosir', priceDeltaMinor: -500 }),
      ]);
      expect(captured.item?.lineTotalMinor).toBe(350);
    });

    it("'catalog' rejects a modifier that does not belong to one of the product's groups", async () => {
      const { tx } = capturingTx({
        modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-extras' }],
        groupRows: [
          {
            id: 'g-extras',
            name: 'Dodaci',
            minSelect: 0,
            maxSelect: 3,
            isRequired: false,
            isActive: true,
          },
        ],
        // The lookup is restricted to the product's groups, so a modifier from another group
        // (another product's, or another tenant's) simply is not returned.
        modifierRows: [],
      });
      service = new OrderService(makeDb(tx));

      await expect(
        service.addItem(
          'order-1',
          {
            productId: 'p-1',
            productName: 'Pica',
            quantity: 1,
            unitPriceMinor: 850,
            modifiers: [{ modifierId: 'm-foreign', name: 'Tuđi', priceDeltaMinor: 0 }],
          },
          { tenantId: 't1', priceSource: 'catalog', discountAllowed: false }
        )
      ).rejects.toThrow(/Modifikator/);
    });

    it("'catalog' rejects a modifier sent without a modifierId (free-text, client-priced)", async () => {
      const { tx } = capturingTx({
        modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-extras' }],
      });
      service = new OrderService(makeDb(tx));

      await expect(
        service.addItem(
          'order-1',
          {
            productId: 'p-1',
            productName: 'Pica',
            quantity: 1,
            unitPriceMinor: 850,
            modifiers: [{ name: 'Popust od kuće', priceDeltaMinor: 0 }],
          },
          { tenantId: 't1', priceSource: 'catalog', discountAllowed: false }
        )
        // The specific message, not just /Modifikator/: without this guard the unknown-modifier
        // lookup below would ALSO reject it, and a generic match would pass either way.
      ).rejects.toThrow(/nedostaje modifierId/);
    });

    const MILK = {
      id: 'g-milk',
      name: 'Mleko',
      minSelect: 1,
      maxSelect: 1,
      isRequired: true,
      isActive: true,
    };
    const milkRows = [
      {
        id: 'm-none',
        groupId: 'g-milk',
        name: 'Bez mleka',
        priceDeltaMinor: 0,
        isDefault: true,
        isActive: true,
      },
      {
        id: 'm-oat',
        groupId: 'g-milk',
        name: 'Ovseno',
        priceDeltaMinor: 50,
        isDefault: false,
        isActive: true,
      },
    ];
    const opts = { tenantId: 't1', priceSource: 'catalog' as const, discountAllowed: false };

    it('applies the default of a required group when nothing is selected (QR guest sends no modifiers)', async () => {
      const { tx, captured } = capturingTx({
        modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-milk' }],
        groupRows: [MILK],
        modifierRows: milkRows,
      });
      service = new OrderService(makeDb(tx));
      await service.addItem(
        'order-1',
        { productId: 'p-1', productName: 'x', quantity: 1, unitPriceMinor: 1 },
        opts
      );
      expect(captured.modifiers).toEqual([
        expect.objectContaining({ modifierId: 'm-none', name: 'Bez mleka' }),
      ]);
    });

    it('rejects a required group that has no default when nothing is selected', async () => {
      const { tx } = capturingTx({
        modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-milk' }],
        groupRows: [MILK],
        modifierRows: milkRows.map((r) => ({ ...r, isDefault: false })),
      });
      service = new OrderService(makeDb(tx));
      await expect(
        service.addItem(
          'order-1',
          { productId: 'p-1', productName: 'x', quantity: 1, unitPriceMinor: 1 },
          opts
        )
      ).rejects.toThrow(/„Mleko“: obavezan izbor/);
    });

    it('rejects fewer than minSelect (min rule alone: group not required, has no default)', async () => {
      const { tx } = capturingTx({
        modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-x' }],
        groupRows: [
          {
            id: 'g-x',
            name: 'Dodaci',
            minSelect: 2,
            maxSelect: 3,
            isRequired: false,
            isActive: true,
          },
        ],
        modifierRows: [
          {
            id: 'm-a',
            groupId: 'g-x',
            name: 'A',
            priceDeltaMinor: 0,
            isDefault: false,
            isActive: true,
          },
          {
            id: 'm-b',
            groupId: 'g-x',
            name: 'B',
            priceDeltaMinor: 0,
            isDefault: false,
            isActive: true,
          },
        ],
      });
      service = new OrderService(makeDb(tx));
      await expect(
        service.addItem(
          'order-1',
          {
            productId: 'p-1',
            productName: 'x',
            quantity: 1,
            unitPriceMinor: 1,
            modifiers: [{ modifierId: 'm-a', name: 'A' }],
          },
          opts
        )
      ).rejects.toThrow(/„Dodaci“: izaberite najmanje 2/);
    });

    it('rejects more than maxSelect', async () => {
      const { tx } = capturingTx({
        modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-milk' }],
        groupRows: [MILK],
        modifierRows: milkRows,
      });
      service = new OrderService(makeDb(tx));
      await expect(
        service.addItem(
          'order-1',
          {
            productId: 'p-1',
            productName: 'x',
            quantity: 1,
            unitPriceMinor: 1,
            modifiers: [
              { modifierId: 'm-none', name: 'a' },
              { modifierId: 'm-oat', name: 'b' },
            ],
          },
          opts
        )
      ).rejects.toThrow(/„Mleko“: najviše 1/);
    });

    describe('unlimited group (max_select NULL, migration 0055)', () => {
      const UNLIMITED = {
        id: 'g-top',
        name: 'Dodaci',
        minSelect: 2,
        maxSelect: null,
        isRequired: false,
        isActive: true,
      };
      const topRows = ['a', 'b', 'c', 'd'].map((x) => ({
        id: `m-${x}`,
        groupId: 'g-top',
        name: x,
        priceDeltaMinor: 10,
        isActive: true,
      }));
      const pick = (n: number) =>
        topRows.slice(0, n).map((r) => ({ modifierId: r.id, name: r.name }));
      const send = (n: number) => {
        const { tx } = capturingTx({
          modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-top' }],
          groupRows: [UNLIMITED],
          modifierRows: topRows,
        });
        service = new OrderService(makeDb(tx));
        return service.addItem(
          'order-1',
          {
            productId: 'p-1',
            productName: 'x',
            quantity: 1,
            unitPriceMinor: 1,
            modifiers: pick(n),
          },
          opts
        );
      };

      it('accepts any number of choices above the minimum', async () => {
        await expect(send(4)).resolves.toBeDefined();
      });

      it('still enforces minSelect', async () => {
        await expect(send(1)).rejects.toThrow(/„Dodaci“: izaberite najmanje 2/);
      });
    });

    it('ignores an inactive required group (no default applied, no rejection)', async () => {
      const { tx, captured } = capturingTx({
        modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-milk' }],
        groupRows: [{ ...MILK, isActive: false }],
        modifierRows: milkRows,
      });
      service = new OrderService(makeDb(tx));
      await service.addItem(
        'order-1',
        { productId: 'p-1', productName: 'x', quantity: 1, unitPriceMinor: 1 },
        opts
      );
      expect(captured.modifiers).toBeUndefined();
      expect(captured.item?.productName).toBe('Pica'); // stored — the assertion above is not vacuous
    });

    // Bounds on the modifier list and quantity: a QR guest order and an offline sync event's
    // JSON payload are both untyped as far as this method is concerned, so a negative or
    // fractional quantity, or an oversized list, must be rejected here rather than trusted.
    // Review finding: [{m-oat,5},{m-none,-4}] gives Σquantity=1 (passes a max-1 group) while
    // Σdelta×quantity is negative (lowers the line total) — each bound below is isolated so a
    // mutation removing just that bound is caught by exactly one test.
    it('rejects a negative modifier quantity', async () => {
      const { tx } = capturingTx({
        modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-milk' }],
        groupRows: [MILK],
        modifierRows: milkRows,
      });
      service = new OrderService(makeDb(tx));
      await expect(
        service.addItem(
          'order-1',
          {
            productId: 'p-1',
            productName: 'x',
            quantity: 1,
            unitPriceMinor: 1,
            modifiers: [
              { modifierId: 'm-oat', name: 'a', quantity: 5 },
              { modifierId: 'm-none', name: 'b', quantity: -4 },
            ],
          },
          opts
        )
      ).rejects.toThrow(/Količina modifikatora mora biti ceo broj od 1 do 10/);
    });

    it('rejects a fractional modifier quantity', async () => {
      const { tx } = capturingTx({
        modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-milk' }],
        groupRows: [MILK],
        modifierRows: milkRows,
      });
      service = new OrderService(makeDb(tx));
      await expect(
        service.addItem(
          'order-1',
          {
            productId: 'p-1',
            productName: 'x',
            quantity: 1,
            unitPriceMinor: 1,
            modifiers: [{ modifierId: 'm-oat', name: 'a', quantity: 1.5 }],
          },
          opts
        )
      ).rejects.toThrow(/Količina modifikatora mora biti ceo broj od 1 do 10/);
    });

    it('rejects a zero modifier quantity', async () => {
      const { tx } = capturingTx({
        modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-milk' }],
        groupRows: [MILK],
        modifierRows: milkRows,
      });
      service = new OrderService(makeDb(tx));
      await expect(
        service.addItem(
          'order-1',
          {
            productId: 'p-1',
            productName: 'x',
            quantity: 1,
            unitPriceMinor: 1,
            modifiers: [{ modifierId: 'm-oat', name: 'a', quantity: 0 }],
          },
          opts
        )
      ).rejects.toThrow(/Količina modifikatora mora biti ceo broj od 1 do 10/);
    });

    it('rejects a modifier quantity above 10', async () => {
      const { tx } = capturingTx({
        modifierGroupsOfProduct: [{ productId: 'p-1', groupId: 'g-milk' }],
        groupRows: [MILK],
        modifierRows: milkRows,
      });
      service = new OrderService(makeDb(tx));
      await expect(
        service.addItem(
          'order-1',
          {
            productId: 'p-1',
            productName: 'x',
            quantity: 1,
            unitPriceMinor: 1,
            modifiers: [{ modifierId: 'm-oat', name: 'a', quantity: 11 }],
          },
          opts
        )
      ).rejects.toThrow(/Količina modifikatora mora biti ceo broj od 1 do 10/);
    });

    it('rejects more than 20 modifiers on one item', async () => {
      const { tx } = capturingTx();
      service = new OrderService(makeDb(tx));
      const modifiers = Array.from({ length: 21 }, (_, i) => ({
        modifierId: `m-${i}`,
        name: `m${i}`,
        quantity: 1,
      }));
      await expect(
        service.addItem(
          'order-1',
          { productId: 'p-1', productName: 'x', quantity: 1, unitPriceMinor: 1, modifiers },
          opts
        )
      ).rejects.toThrow(/Najviše 20 modifikatora po stavci/);
    });

    it('rejects a kitchen note over 200 characters', async () => {
      const { tx } = capturingTx();
      service = new OrderService(makeDb(tx));
      await expect(
        service.addItem(
          'order-1',
          {
            productId: 'p-1',
            productName: 'x',
            quantity: 1,
            unitPriceMinor: 1,
            note: 'x'.repeat(201),
          },
          opts
        )
      ).rejects.toThrow(/Napomena može imati najviše 200 znakova/);
    });

    it("'caller' truncates an over-long note to 200 characters instead of rejecting the item (Wolt/Glovo platform note)", async () => {
      const { tx, captured } = capturingTx();
      service = new OrderService(makeDb(tx));
      const longNote = 'y'.repeat(250);
      await service.addItem(
        'order-1',
        {
          productName: 'x',
          quantity: 1,
          unitPriceMinor: 1,
          note: longNote,
        },
        { tenantId: 't1', priceSource: 'caller' }
      );
      expect(captured.item?.note).toBe(longNote.slice(0, 200));
      expect(captured.item?.note?.length).toBe(200);
    });

    it("'catalog' validates the discount against the catalog price, not the client's", async () => {
      const { tx } = capturingTx();
      service = new OrderService(makeDb(tx));

      // 900 would be allowed against a forged unit price of 1000, but not against the real 850.
      // discountAllowed: true so the request reaches the value check at all.
      await expect(
        service.addItem(
          'order-1',
          {
            productId: 'p-1',
            productName: 'Pica',
            quantity: 1,
            unitPriceMinor: 1000,
            discountMinor: 900,
          },
          { tenantId: 't1', priceSource: 'catalog', discountAllowed: true }
        )
      ).rejects.toThrow(/Popust ne može biti negativan niti veći/);
    });

    it("'catalog' refuses a discount from a caller without the orders.discount permission", async () => {
      const { tx, captured } = capturingTx();
      service = new OrderService(makeDb(tx));

      await expect(
        service.addItem(
          'order-1',
          {
            productId: 'p-1',
            productName: 'Pica',
            quantity: 1,
            unitPriceMinor: 850,
            discountMinor: 850,
          },
          { tenantId: 't1', priceSource: 'catalog', discountAllowed: false }
        )
      ).rejects.toThrow(/orders\.discount/);
      expect(captured.item).toBeUndefined();
    });

    it("'catalog' applies a discount from a caller that holds orders.discount", async () => {
      const { tx, captured } = capturingTx();
      service = new OrderService(makeDb(tx));

      await service.addItem(
        'order-1',
        {
          productId: 'p-1',
          productName: 'Pica',
          quantity: 1,
          unitPriceMinor: 850,
          discountMinor: 100,
        },
        { tenantId: 't1', priceSource: 'catalog', discountAllowed: true }
      );

      expect(captured.item?.discountMinor).toBe(100);
      expect(captured.item?.lineTotalMinor).toBe(750);
    });

    it("'catalog' ignores a client-supplied tax rate", async () => {
      const { tx, captured } = capturingTx();
      service = new OrderService(makeDb(tx));

      await service.addItem(
        'order-1',
        {
          productId: 'p-1',
          productName: 'Pica',
          quantity: 1,
          unitPriceMinor: 850,
          taxRateBps: 5000,
        },
        { tenantId: 't1', priceSource: 'catalog', discountAllowed: false }
      );

      // No client sends a tax rate today, so the stored rate stays what every real order has now.
      expect(captured.item?.taxRateBps).toBe(0);
      expect(captured.item?.taxMinor).toBe(0);
      expect(captured.item?.lineTotalMinor).toBe(850);
    });

    it("'caller' keeps the caller's price, name and modifier price (trusted integrations only)", async () => {
      const { tx, captured } = capturingTx();
      service = new OrderService(makeDb(tx));

      await service.addItem(
        'order-1',
        {
          productId: 'p-1',
          productName: 'Pizza (Wolt)',
          quantity: 1,
          unitPriceMinor: 990,
          modifiers: [{ name: 'Extra sir', priceDeltaMinor: 120 }],
        },
        { tenantId: 't1', priceSource: 'caller' }
      );

      expect(captured.item?.unitPriceMinor).toBe(990);
      expect(captured.item?.productName).toBe('Pizza (Wolt)');
      expect(captured.modifiers?.[0]).toEqual(
        expect.objectContaining({ name: 'Extra sir', priceDeltaMinor: 120 })
      );
    });
  });

  describe('changeStatus', () => {
    it('baca ConflictException kada je narudžba zastarela (expectedRevision)', async () => {
      const tx = makeTx();
      tx.orderRow.revision = 5;
      tx.select = makeSelect((table: any) => (table === schema.orders ? [tx.orderRow] : []));
      db = makeDb(tx);
      service = new OrderService(db);

      await expect(
        service.changeStatus('order-1', 'sent', { tenantId: 't1', expectedRevision: 4 })
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('omogućava dozvoljen prelaz i beleži istoriju', async () => {
      const tx = makeTx();
      tx.orderRow.status = 'open';
      db = makeDb(tx);
      service = new OrderService(db);

      const result = await service.changeStatus('order-1', 'sent', { tenantId: 't1' });
      expect(result.status).toBe('open'); // getOrderDetail čita red iz moka
      expect(tx.insert).toHaveBeenCalledWith(schema.orderStatusHistory);
    });
  });

  describe('list + countOrders (paginacija)', () => {
    it('primenjuje limit i offset na list', async () => {
      const rows = [{ id: 'order-1' }];
      db = makeDb();
      db.select.mockReturnValue({
        from: jest.fn(() => ({
          where: jest.fn(() => ({
            orderBy: jest.fn(() => ({
              limit: jest.fn(() => ({ offset: jest.fn().mockResolvedValue(rows) })),
            })),
          })),
        })),
      });
      service = new OrderService(db);

      const result = await service.list({
        locationId: 'loc-1',
        limit: 25,
        offset: 50,
        tenantId: 't1',
      });
      expect(result).toEqual(rows);
    });

    it('countOrders vraca ukupan broj', async () => {
      db = makeDb();
      db.select.mockReturnValue({
        from: jest.fn(() => ({ where: jest.fn(() => q([{ value: 7 }])) })),
      });
      service = new OrderService(db);

      const total = await service.countOrders({ locationId: 'loc-1', tenantId: 't1' });
      expect(total).toBe(7);
    });
  });

  describe('sendItemsToKitchen', () => {
    it('ne radi nista kada nema pending stavki (itemIds undefined)', async () => {
      const tx = makeTx(); // orderItems → []
      db = makeDb(tx);
      service = new OrderService(db);

      const result = await service.sendItemsToKitchen('order-1', undefined, { tenantId: 't1' });
      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(result.items).toEqual([]);
      expect(tx.update).not.toHaveBeenCalled();
    });

    it('eksplicitno prazan niz ne salje nista', async () => {
      const tx = makeTx();
      db = makeDb(tx);
      service = new OrderService(db);

      const result = await service.sendItemsToKitchen('order-1', [], { tenantId: 't1' });
      expect(result.items).toEqual([]);
      expect(tx.update).not.toHaveBeenCalled();
    });

    it('salje pending stavke i prebacuje open → sent uz istoriju', async () => {
      const tx = makeTx();
      const pending = [
        {
          id: 'item-1',
          orderId: 'order-1',
          status: 'pending',
          displayOrder: 1,
          createdAt: new Date(),
        },
      ];
      tx.select = makeSelect((table: any) =>
        table === schema.orders ? [tx.orderRow] : table === schema.orderItems ? pending : []
      );
      db = makeDb(tx);
      service = new OrderService(db);

      await service.sendItemsToKitchen('order-1', undefined, { tenantId: 't1' });
      expect(tx.update).toHaveBeenCalledWith(schema.orderItems); // stavke → sent
      expect(tx.update).toHaveBeenCalledWith(schema.orders); // narudžba → sent
      expect(tx.insert).toHaveBeenCalledWith(schema.orderStatusHistory);
    });

    it('odbija slanje kada je narudzba zatvorena', async () => {
      const tx = makeTx();
      tx.orderRow.status = 'closed';
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(
        service.sendItemsToKitchen('order-1', undefined, { tenantId: 't1' })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('does not create duplicate production tickets on a redelivery of the same explicit itemIds (Phase 2 offline slice 2 idempotency)', async () => {
      const tx = makeTx();
      // Both items are already 'sent' -- as they would be on a redelivered
      // order.sent_to_kitchen.offline sync event whose first application already succeeded.
      const alreadySent = [
        { id: 'item-1', orderId: 'order-1', status: 'sent', kitchenStation: 'bar' },
        { id: 'item-2', orderId: 'order-1', status: 'sent', kitchenStation: 'bar' },
      ];
      tx.select = makeSelect((table: any) =>
        table === schema.orders ? [tx.orderRow] : table === schema.orderItems ? alreadySent : []
      );
      db = makeDb(tx);
      service = new OrderService(db);

      await service.sendItemsToKitchen('order-1', ['item-1', 'item-2'], {
        tenantId: 't1',
        employeeId: 'emp-1',
      });

      // The status update still runs (harmless -- sets 'sent' items to 'sent' again), but no
      // new production ticket may be created for items that were not newly transitioned.
      expect(tx.insert).not.toHaveBeenCalledWith(schema.productionTickets);
    });
  });

  describe('voidItem', () => {
    it('ponistava stavku i belezi istoriju', async () => {
      const tx = makeTx();
      db = makeDb(tx);
      service = new OrderService(db);

      const result = await service.voidItem('order-1', 'item-1', {
        tenantId: 't1',
        reason: 'greska',
        allowSent: true,
      });
      expect(tx.update).toHaveBeenCalledWith(schema.orderItems);
      expect(tx.insert).toHaveBeenCalledWith(schema.orderStatusHistory);
      expect(result.items).toEqual([]);
    });

    it('baca NotFoundException kada stavka ne postoji', async () => {
      const tx = makeTx();
      tx.update = jest.fn((table: any) =>
        table === schema.orderItems
          ? {
              set: jest.fn(() => ({
                where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([]) })),
              })),
            }
          : {
              set: jest.fn(() => ({
                where: jest.fn(() => ({
                  returning: jest.fn().mockResolvedValue([{ id: 'order-1' }]),
                  then: (r: any) => r(undefined),
                })),
              })),
            }
      );
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(
        service.voidItem('order-1', 'missing', { tenantId: 't1', allowSent: true })
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('odbija ponistavanje kada je narudzba ponistena (voided)', async () => {
      const tx = makeTx();
      tx.orderRow.status = 'voided';
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(
        service.voidItem('order-1', 'item-1', { tenantId: 't1', allowSent: true })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    // ---------------------------------------------------------------------
    // Cancel delta event (FAZA 3 §28-35) — closes the "Cancel / change delta
    // events" Deferred item. `lastSet` hvata polja poslednjeg `.set(...)` po
    // tabeli tako da test provjeri STVARNE vrednosti (cancelledAt/cancelReason/
    // derived ticket status), ne samo da je update pozvan.
    // ---------------------------------------------------------------------
    function makeVoidDeltaTx(
      options: {
        ticketItemStatus?: string;
        siblingStatus?: string;
        ticketStatus?: string;
      } = {}
    ) {
      const base = makeTx();
      const ticketItemRow: Row = {
        id: 'ti-1',
        productionTicketId: 'ticket-1',
        sourceOrderItemId: 'item-1',
        status: options.ticketItemStatus ?? 'preparing',
        version: 1,
      };
      const siblingRow: Row = {
        id: 'ti-2',
        productionTicketId: 'ticket-1',
        sourceOrderItemId: 'item-2',
        status: options.siblingStatus ?? 'ready',
        version: 1,
      };
      const ticketRow: Row = {
        id: 'ticket-1',
        sourceOrderId: 'order-1',
        stationId: 'station-1',
        status: options.ticketStatus ?? 'preparing',
        version: 1,
        tableDisplayNameSnapshot: 'Sto 3',
      };
      let ticketItemsQueryCount = 0;
      const lastSet = new Map<any, Record<string, unknown>>();
      base.lastSet = lastSet;
      base.select = jest.fn(() => ({
        from: jest.fn((table: any) => {
          if (table === schema.orders)
            return {
              where: jest.fn(() => q([base.orderRow])),
              limit: jest.fn(() => q([base.orderRow])),
            };
          if (table === schema.productionTicketItems) {
            ticketItemsQueryCount += 1;
            // 1st call: "find this order item's ticket item(s)" (source_order_item_id filter,
            // just the one row) — 2nd+ call: "load ticket siblings" (production_ticket_id filter,
            // the whole ticket). The generic mock can't apply real predicates, so this call-count
            // split stands in for it, mirroring how kds.service.spec.ts's makeTx does the same.
            const rows =
              ticketItemsQueryCount === 1 ? [ticketItemRow] : [ticketItemRow, siblingRow];
            return { where: jest.fn(() => q(rows)) };
          }
          if (table === schema.productionTickets) {
            return { where: jest.fn(() => q([ticketRow])), limit: jest.fn(() => q([ticketRow])) };
          }
          return { where: jest.fn(() => q([])) };
        }),
      }));
      base.update = jest.fn((table: any) => ({
        set: jest.fn((fields: Record<string, unknown>) => {
          lastSet.set(table, fields);
          return {
            where: jest.fn(() => ({
              returning: jest
                .fn()
                .mockImplementation(async () =>
                  table === schema.orders ? claimedOrderRows(base.orderRow) : [{ id: 'item-1' }]
                ),
            })),
          };
        }),
      }));
      return base;
    }

    it('cancel delta: void-ovana stavka koja je poslata u kuhinju otkazuje ProductionTicketItem, re-derivuje ticket i emituje board-changed', async () => {
      const tx = makeVoidDeltaTx({ siblingStatus: 'preparing', ticketStatus: 'preparing' });
      db = makeDb(tx);
      const kdsEvents = new KdsEventsService();
      const boardSpy = jest.spyOn(kdsEvents, 'emitBoardChanged');
      const readySpy = jest.spyOn(kdsEvents, 'emitOrderReady');
      service = new OrderService(db, kdsEvents);

      await service.voidItem('order-1', 'item-1', {
        tenantId: 't1',
        reason: 'pogrešna stavka',
        allowSent: true,
      });

      const itemSet = tx.lastSet.get(schema.productionTicketItems);
      expect(itemSet).toMatchObject({ status: 'cancelled', cancelReason: 'pogrešna stavka' });
      expect(itemSet.cancelledAt).toBeInstanceOf(Date);

      // Preostala (ne-cancelled) sibling stavka je 'preparing' → ticket i dalje 'preparing'.
      const ticketSet = tx.lastSet.get(schema.productionTickets);
      expect(ticketSet).toMatchObject({ status: 'preparing' });

      expect(boardSpy).toHaveBeenCalledWith({
        tenantId: 't1',
        locationId: 'loc-1',
        stationId: 'station-1',
      });
      expect(readySpy).not.toHaveBeenCalled();
    });

    it('cancel delta: kad otkazivanje ostavi SVE preostale stavke ready, ticket derivira na ready i emituje order:ready (exactly-once check)', async () => {
      const tx = makeVoidDeltaTx({ siblingStatus: 'ready', ticketStatus: 'preparing' });
      db = makeDb(tx);
      const kdsEvents = new KdsEventsService();
      const boardSpy = jest.spyOn(kdsEvents, 'emitBoardChanged');
      const readySpy = jest.spyOn(kdsEvents, 'emitOrderReady');
      service = new OrderService(db, kdsEvents);

      await service.voidItem('order-1', 'item-1', {
        tenantId: 't1',
        reason: 'stavka nedostupna',
        allowSent: true,
      });

      const ticketSet = tx.lastSet.get(schema.productionTickets);
      expect(ticketSet).toMatchObject({ status: 'ready' });
      expect(ticketSet.readyAt).toBeInstanceOf(Date);

      expect(boardSpy).toHaveBeenCalled();
      expect(readySpy).toHaveBeenCalledWith(
        expect.objectContaining({ orderId: 'order-1', tableDisplayName: 'Sto 3' })
      );
    });

    it('cancel delta: preskače stavke koje nemaju ProductionTicketItem (nikad poslate u kuhinju) — ne emituje ništa', async () => {
      const tx = makeTx(); // default: productionTicketItems select → []
      db = makeDb(tx);
      const kdsEvents = new KdsEventsService();
      const boardSpy = jest.spyOn(kdsEvents, 'emitBoardChanged');
      service = new OrderService(db, kdsEvents);

      await service.voidItem('order-1', 'item-1', {
        tenantId: 't1',
        reason: 'nikad poslato',
        allowSent: true,
      });
      expect(boardSpy).not.toHaveBeenCalled();
    });
  });

  describe('updateItemQuantity', () => {
    function makeQuantityTx() {
      const base = makeTx();
      const orderItemRow: Row = {
        id: 'item-1',
        orderId: 'order-1',
        quantity: 2,
        unitPriceMinor: 500,
        taxRateBps: 1000,
        discountMinor: 0,
        status: 'preparing',
      };
      const ticketItemRow: Row = {
        id: 'ti-1',
        productionTicketId: 'ticket-1',
        sourceOrderItemId: 'item-1',
        status: 'preparing',
        quantitySnapshot: 2,
        version: 1,
      };
      const ticketRow: Row = { id: 'ticket-1', stationId: 'station-1' };
      const lastSet = new Map<any, Record<string, unknown>>();
      base.lastSet = lastSet;
      base.select = jest.fn(() => ({
        from: jest.fn((table: any) => {
          if (table === schema.orders)
            return {
              where: jest.fn(() => q([base.orderRow])),
              limit: jest.fn(() => q([base.orderRow])),
            };
          if (table === schema.orderItems)
            return {
              where: jest.fn(() => q([orderItemRow])),
              limit: jest.fn(() => q([orderItemRow])),
            };
          if (table === schema.orderItemModifiers) return { where: jest.fn(() => q([])) };
          if (table === schema.productionTicketItems)
            return { where: jest.fn(() => q([ticketItemRow])) };
          if (table === schema.productionTickets)
            return { where: jest.fn(() => q([ticketRow])), limit: jest.fn(() => q([ticketRow])) };
          return { where: jest.fn(() => q([])) };
        }),
      }));
      base.update = jest.fn((table: any) => ({
        set: jest.fn((fields: Record<string, unknown>) => {
          lastSet.set(table, fields);
          return {
            where: jest.fn(() => ({
              returning: jest
                .fn()
                .mockImplementation(async () =>
                  table === schema.orders ? claimedOrderRows(base.orderRow) : [{ id: 'item-1' }]
                ),
            })),
          };
        }),
      }));
      return base;
    }

    it('odbija nevalidnu (≤0 ili neceo broj) količinu', async () => {
      db = makeDb();
      service = new OrderService(db);
      const o = { tenantId: 't1', allowReduceSent: false };
      await expect(service.updateItemQuantity('order-1', 'item-1', 0, o)).rejects.toBeInstanceOf(
        BadRequestException
      );
      await expect(service.updateItemQuantity('order-1', 'item-1', -2, o)).rejects.toBeInstanceOf(
        BadRequestException
      );
      await expect(service.updateItemQuantity('order-1', 'item-1', 1.5, o)).rejects.toBeInstanceOf(
        BadRequestException
      );
    });

    it('baca NotFoundException kada stavka ne postoji', async () => {
      const tx = makeTx();
      tx.select = jest.fn(() => ({
        from: jest.fn((table: any) => {
          if (table === schema.orders) return { where: jest.fn(() => q([tx.orderRow])) };
          return { where: jest.fn(() => q([])) };
        }),
      }));
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(
        service.updateItemQuantity('order-1', 'missing', 3, {
          tenantId: 't1',
          allowReduceSent: false,
        })
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('menja količinu i cenu stavke; ako je već poslata u kuhinju, upisuje quantitySnapshot na ProductionTicketItem i emituje board-changed', async () => {
      const tx = makeQuantityTx();
      db = makeDb(tx);
      const kdsEvents = new KdsEventsService();
      const boardSpy = jest.spyOn(kdsEvents, 'emitBoardChanged');
      service = new OrderService(db, kdsEvents);

      await service.updateItemQuantity('order-1', 'item-1', 5, {
        tenantId: 't1',
        employeeId: 'emp-1',
        allowReduceSent: false,
      });

      const orderItemSet = tx.lastSet.get(schema.orderItems);
      expect(orderItemSet).toMatchObject({ quantity: 5 });

      const ticketItemSet = tx.lastSet.get(schema.productionTicketItems);
      expect(ticketItemSet).toMatchObject({ quantitySnapshot: 5 });

      expect(boardSpy).toHaveBeenCalledWith({
        tenantId: 't1',
        locationId: 'loc-1',
        stationId: 'station-1',
      });
    });

    it('ne dira KDS ticket i ne emituje ništa kad stavka nikad nije poslata u kuhinju', async () => {
      const tx = makeTx();
      const orderItemRow: Row = {
        id: 'item-1',
        orderId: 'order-1',
        quantity: 2,
        unitPriceMinor: 500,
        taxRateBps: 1000,
        discountMinor: 0,
        status: 'pending',
      };
      tx.select = jest.fn(() => ({
        from: jest.fn((table: any) => {
          if (table === schema.orders)
            return {
              where: jest.fn(() => q([tx.orderRow])),
              limit: jest.fn(() => q([tx.orderRow])),
            };
          if (table === schema.orderItems)
            return {
              where: jest.fn(() => q([orderItemRow])),
              limit: jest.fn(() => q([orderItemRow])),
            };
          return { where: jest.fn(() => q([])) }; // productionTicketItems → [] (never dispatched)
        }),
      }));
      db = makeDb(tx);
      const kdsEvents = new KdsEventsService();
      const boardSpy = jest.spyOn(kdsEvents, 'emitBoardChanged');
      service = new OrderService(db, kdsEvents);

      await service.updateItemQuantity('order-1', 'item-1', 4, {
        tenantId: 't1',
        allowReduceSent: false,
      });
      expect(boardSpy).not.toHaveBeenCalled();
    });
  });

  describe('changeStatus edge cases', () => {
    it('odbija nepoznat status', async () => {
      db = makeDb();
      service = new OrderService(db);
      await expect(
        service.changeStatus('order-1', 'bogus', { tenantId: 't1' })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('odbija nedozvoljen prelaz (open → served)', async () => {
      const tx = makeTx();
      tx.orderRow.status = 'open';
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(
        service.changeStatus('order-1', 'served', { tenantId: 't1' })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('lapsedFinish: an open bill (items never sent) cannot be sent to the kitchen (402), nothing written', async () => {
      const tx = makeTx();
      tx.orderRow.status = 'open';
      db = makeDb(tx);
      service = new OrderService(db);
      const err: any = await service
        .changeStatus('order-1', 'sent', { tenantId: 't1', lapsedFinish: true })
        .catch((e) => e);
      expect(err.getStatus()).toBe(402);
      expect(tx.update).not.toHaveBeenCalled();
    });

    it('lapsedFinish: under a suspension the refusal says licence_blocked/suspended, not an expiry', async () => {
      const tx = makeTx();
      tx.orderRow.status = 'draft';
      db = makeDb(tx);
      service = new OrderService(db);
      const err: any = await service
        .changeStatus('order-1', 'sent', {
          tenantId: 't1',
          lapsedFinish: true,
          licence: { state: 'EXPIRED', reason: 'suspended' },
        })
        .catch((e) => e);
      expect(err.getStatus()).toBe(402);
      expect(err.getResponse()).toMatchObject({ code: 'licence_blocked', reason: 'suspended' });
    });

    it.each(['draft'])(
      'lapsedFinish: an order that was never started (%s) cannot be moved (402), nothing is written',
      async (from) => {
        const tx = makeTx();
        tx.orderRow.status = from;
        db = makeDb(tx);
        service = new OrderService(db);
        const err: any = await service
          .changeStatus('order-1', 'sent', { tenantId: 't1', lapsedFinish: true })
          .catch((e) => e);
        expect(err.getStatus()).toBe(402);
        expect(err.getResponse()).toMatchObject({ code: 'subscription_expired' });
        expect(tx.update).not.toHaveBeenCalled();
      }
    );

    it('lapsedFinish: forceClose of an unpaid bill is refused (402), nothing is written', async () => {
      const tx = makeTx();
      tx.orderRow.status = 'sent';
      db = makeDb(tx);
      service = new OrderService(db);
      const err: any = await service
        .changeStatus('order-1', 'closed', {
          tenantId: 't1',
          lapsedFinish: true,
          forceClose: { reason: 'gost otišao' },
        })
        .catch((e) => e);
      expect(err.getStatus()).toBe(402);
      expect(tx.update).not.toHaveBeenCalled();
    });

    it('lapsedFinish: an order already in the kitchen can still be finished (sent → served)', async () => {
      const tx = makeTx();
      tx.orderRow.status = 'sent';
      db = makeDb(tx);
      service = new OrderService(db);
      await service.changeStatus('order-1', 'served', { tenantId: 't1', lapsedFinish: true });
      expect(tx.update).toHaveBeenCalled();
    });

    it('istovetni status ne radi nista (no-op)', async () => {
      const tx = makeTx();
      tx.orderRow.status = 'open';
      db = makeDb(tx);
      service = new OrderService(db);

      const result = await service.changeStatus('order-1', 'open', { tenantId: 't1' });
      expect(tx.update).not.toHaveBeenCalled();
      expect(result.status).toBe('open');
    });

    it('zatvaranje oslobadja sto i belezi istoriju (sent → closed)', async () => {
      const tx = makeTx();
      tx.liveItems.push({ id: 'item-1' });
      tx.orderRow.status = 'sent';
      db = makeDb(tx);
      service = new OrderService(db);

      await service.changeStatus('order-1', 'closed', { tenantId: 't1' });
      expect(tx.update).toHaveBeenCalledWith(schema.tables);
      expect(tx.insert).toHaveBeenCalledWith(schema.orderStatusHistory);
    });
  });

  describe('addItem edge cases', () => {
    it('odbija nekorektnu kolicinu', async () => {
      const tx = makeTx();
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(
        service.addItem(
          'order-1',
          { productName: 'X', quantity: 0, unitPriceMinor: 100 },
          { tenantId: 't1', priceSource: 'caller' }
        )
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('odbija negativnu jedinicnu cenu', async () => {
      const tx = makeTx();
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(
        service.addItem(
          'order-1',
          { productName: 'X', quantity: 1, unitPriceMinor: -5 },
          { tenantId: 't1', priceSource: 'caller' }
        )
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('odbija popust veci od vrednosti stavke', async () => {
      const tx = makeTx();
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(
        service.addItem(
          'order-1',
          {
            productName: 'X',
            quantity: 2,
            unitPriceMinor: 100,
            discountMinor: 300,
          },
          { tenantId: 't1', priceSource: 'caller' }
        )
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('odbija varijantu koja ne pripada proizvodu', async () => {
      const tx = makeTx();
      tx.query.products.findFirst.mockResolvedValue({ id: 'p1', tenantId: 't1' });
      tx.query.productVariants.findFirst.mockResolvedValue({
        id: 'v1',
        productId: 'other-product',
      });
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(
        service.addItem(
          'order-1',
          {
            productId: 'p1',
            variantId: 'v1',
            productName: 'X',
            quantity: 1,
            unitPriceMinor: 100,
          },
          { tenantId: 't1', priceSource: 'caller' }
        )
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('ubacuje modifikatore kada su dati', async () => {
      const tx = makeTx();
      db = makeDb(tx);
      service = new OrderService(db);

      await service.addItem(
        'order-1',
        {
          productName: 'Pizza',
          quantity: 1,
          unitPriceMinor: 500,
          modifiers: [{ name: 'Extra sir', priceDeltaMinor: 100 }],
        },
        { tenantId: 't1', priceSource: 'caller' }
      );
      expect(tx.insert).toHaveBeenCalledWith(schema.orderItemModifiers);
    });
  });

  describe('create defaults', () => {
    it('primenjuje podrazumevane vrednosti pri kreiranju', async () => {
      const tx = makeTx();
      tx.insert = jest.fn((table: any) =>
        table === schema.orders ? makeInsertReturning([tx.orderRow]) : makeInsertVoid()
      );
      db = makeDb(tx);
      service = new OrderService(db);

      await service.create({ tenantId: 't1', locationId: 'loc-1' });
      const idx = tx.insert.mock.calls.findIndex((c: any) => c[0] === schema.orders);
      const values = tx.insert.mock.results[idx].value.values.mock.calls[0][0];
      expect(values).toMatchObject({
        status: 'open',
        type: 'dine_in',
        guestCount: 1,
        currency: 'RSD',
        revision: 1,
        totalMinor: 0,
      });
    });
  });
});

/**
 * Order status state machine (audit risk R4).
 *
 * The matrix below is transcribed BY HAND from the business rules rather than
 * imported from OrderService.ALLOWED_TRANSITIONS — reading the service's own
 * table back would only assert that it equals itself. Transcribed, it is a
 * change detector: editing the service's table without a matching, deliberate
 * edit here fails the suite, which is what you want for the machine that
 * decides whether an order can still be paid, cancelled or voided.
 *
 * The invariant tests that follow express the same rules a second way (no
 * going backwards, terminal states are terminal, everything live can be
 * abandoned), so a wrong edit has to survive two differently-shaped checks.
 */
const ALL_STATUSES = [
  'draft',
  'open',
  'sent',
  'in_progress',
  'ready',
  'served',
  'closed',
  'voided',
  'cancelled',
] as const;

type OrderStatus = (typeof ALL_STATUSES)[number];

const EXPECTED_ALLOWED: Record<OrderStatus, OrderStatus[]> = {
  draft: ['open', 'sent', 'cancelled', 'voided'],
  open: ['sent', 'cancelled', 'voided'],
  sent: ['in_progress', 'ready', 'served', 'closed', 'cancelled', 'voided'],
  in_progress: ['ready', 'served', 'closed', 'cancelled', 'voided'],
  ready: ['served', 'closed', 'cancelled', 'voided'],
  served: ['closed', 'cancelled', 'voided'],
  // A closed order is settled: the only way out is voiding it.
  closed: ['voided'],
  voided: [],
  cancelled: [],
};

/** Forward progress order of the "live" lifecycle, used by the invariants. */
const LIFECYCLE: OrderStatus[] = [
  'draft',
  'open',
  'sent',
  'in_progress',
  'ready',
  'served',
  'closed',
];
const TERMINAL: OrderStatus[] = ['voided', 'cancelled'];

describe('OrderService.changeStatus — full transition matrix', () => {
  function serviceAt(status: OrderStatus) {
    const tx = makeTx();
    tx.liveItems.push({ id: 'item-1' });
    tx.orderRow.status = status;
    const db = makeDb(tx);
    return { service: new OrderService(db), tx };
  }

  const cases: Array<[OrderStatus, OrderStatus, boolean]> = [];
  for (const from of ALL_STATUSES) {
    for (const to of ALL_STATUSES) {
      if (from === to) continue;
      cases.push([from, to, EXPECTED_ALLOWED[from].includes(to)]);
    }
  }

  it.each(cases.filter(([, , allowed]) => allowed))('allows %s → %s', async (from, to) => {
    const { service, tx } = serviceAt(from);

    const result = await service.changeStatus('order-1', to, { tenantId: 't1' });

    expect(result).toBeDefined();
    // The write and the audit trail must both happen, not just one.
    expect(tx.update).toHaveBeenCalledWith(schema.orders);
    expect(tx.insert).toHaveBeenCalledWith(schema.orderStatusHistory);
  });

  it.each(cases.filter(([, , allowed]) => !allowed))('rejects %s → %s', async (from, to) => {
    const { service, tx } = serviceAt(from);

    await expect(service.changeStatus('order-1', to, { tenantId: 't1' })).rejects.toBeInstanceOf(
      BadRequestException
    );
    // A refused transition must leave no trace at all.
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it.each(ALL_STATUSES)('treats %s → itself as a no-op rather than an error', async (status) => {
    const { service, tx } = serviceAt(status);

    const result = await service.changeStatus('order-1', status, { tenantId: 't1' });

    expect(result.status).toBe(status);
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
  });
});

describe('OrderService.changeStatus — state machine invariants', () => {
  function serviceAt(status: OrderStatus) {
    const tx = makeTx();
    tx.orderRow.status = status;
    const db = makeDb(tx);
    return { service: new OrderService(db), tx };
  }

  it.each(TERMINAL)('%s is terminal: nothing at all may follow it', async (terminal) => {
    for (const to of ALL_STATUSES) {
      if (to === terminal) continue;
      const { service } = serviceAt(terminal);
      await expect(service.changeStatus('order-1', to, { tenantId: 't1' })).rejects.toBeInstanceOf(
        BadRequestException
      );
    }
  });

  it('never allows moving backwards through the lifecycle', async () => {
    for (let i = 0; i < LIFECYCLE.length; i++) {
      for (let j = 0; j < i; j++) {
        const from = LIFECYCLE[i];
        const to = LIFECYCLE[j];
        const { service } = serviceAt(from);
        await expect(
          service.changeStatus('order-1', to, { tenantId: 't1' })
        ).rejects.toBeInstanceOf(BadRequestException);
      }
    }
  });

  it.each(LIFECYCLE.filter((s) => s !== 'closed'))(
    'lets a live order in %s still be cancelled or voided',
    async (from) => {
      for (const abandon of TERMINAL) {
        const { service } = serviceAt(from);
        await expect(
          service.changeStatus('order-1', abandon, { tenantId: 't1' })
        ).resolves.toBeDefined();
      }
    }
  );

  it('does not let a settled (closed) order be cancelled — only voided', async () => {
    const cancelAttempt = serviceAt('closed');
    await expect(
      cancelAttempt.service.changeStatus('order-1', 'cancelled', { tenantId: 't1' })
    ).rejects.toBeInstanceOf(BadRequestException);

    const voidAttempt = serviceAt('closed');
    await expect(
      voidAttempt.service.changeStatus('order-1', 'voided', { tenantId: 't1' })
    ).resolves.toBeDefined();
  });
});

describe('OrderService.changeStatus — side effects', () => {
  function serviceAt(status: OrderStatus, orderOverrides: Row = {}) {
    const tx = makeTx();
    tx.liveItems.push({ id: 'item-1' });
    tx.orderRow.status = status;
    Object.assign(tx.orderRow, orderOverrides);
    const db = makeDb(tx);
    return { service: new OrderService(db), tx };
  }

  /** Fields passed to `.set()` for a given table across all update calls. */
  function setPayloads(tx: any, table: any): Record<string, unknown>[] {
    return tx.update.mock.calls
      .map((call: any[], index: number) => ({ table: call[0], index }))
      .filter((entry: any) => entry.table === table)
      .flatMap((entry: any) =>
        tx.update.mock.results[entry.index].value.set.mock.calls.map((c: any[]) => c[0])
      );
  }

  it.each(['closed', 'voided', 'cancelled'] as OrderStatus[])(
    'frees the table when the order ends as %s',
    async (to) => {
      const { service, tx } = serviceAt('sent');

      await service.changeStatus('order-1', to, { tenantId: 't1' });

      expect(tx.update).toHaveBeenCalledWith(schema.tables);
      expect(setPayloads(tx, schema.tables)).toEqual([
        expect.objectContaining({ status: 'available' }),
      ]);
    }
  );

  it.each(['in_progress', 'ready', 'served'] as OrderStatus[])(
    'keeps the table occupied while the order is merely progressing to %s',
    async (to) => {
      const { service, tx } = serviceAt('sent');

      await service.changeStatus('order-1', to, { tenantId: 't1' });

      expect(tx.update).not.toHaveBeenCalledWith(schema.tables);
    }
  );

  it('stamps closedAt only when the order actually closes', async () => {
    const closing = serviceAt('served');
    await closing.service.changeStatus('order-1', 'closed', { tenantId: 't1' });
    expect(setPayloads(closing.tx, schema.orders)[0]).toEqual(
      expect.objectContaining({ status: 'closed', closedAt: expect.any(Date) })
    );

    const progressing = serviceAt('sent');
    await progressing.service.changeStatus('order-1', 'ready', { tenantId: 't1' });
    expect(setPayloads(progressing.tx, schema.orders)[0]).not.toHaveProperty('closedAt');
  });

  it('does not try to free a table for an order that never had one', async () => {
    const { service, tx } = serviceAt('sent', { tableId: null });

    await service.changeStatus('order-1', 'closed', { tenantId: 't1' });

    expect(tx.update).not.toHaveBeenCalledWith(schema.tables);
  });
});
