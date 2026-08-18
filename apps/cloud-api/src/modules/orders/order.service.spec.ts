import { OrderService } from './order.service';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import * as schema from '../../database/schema';

type Row = Record<string, any>;

function makeInsertReturning(rows: Row[]) {
  return { values: jest.fn(() => ({ returning: jest.fn().mockResolvedValue(rows) })) };
}

function makeInsertVoid() {
  return { values: jest.fn().mockResolvedValue(undefined) };
}

// Thenable + chainable query result: awaiting it resolves to `rows`, and it
// also supports .limit()/.orderBy()/.offset() chains used by drizzle builders.
function q(rows: Row[]) {
  const promise = Promise.resolve(rows);
  const result: any = {
    limit: jest.fn(() => q(rows)),
    offset: jest.fn(() => q(rows)),
    orderBy: jest.fn(() => q(rows)),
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

function makeTx(overrides: Partial<any> = {}) {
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
        : makeInsertReturning([orderRow]),
    ),
    update: jest.fn(() => ({
      set: jest.fn(() => ({
        where: jest.fn(() => ({
          returning: jest.fn().mockResolvedValue([{ id: 'order-1' }]),
          then: (resolve: any) => resolve(undefined),
        })),
      })),
    })),
    select: makeSelect((table: any) =>
      table === schema.orders
        ? [orderRow]
        : table === schema.orderItems
          ? []
          : [],
    ),
    query: {
      products: { findFirst: jest.fn() },
      productVariants: { findFirst: jest.fn() },
      locations: { findFirst: jest.fn().mockResolvedValue({ id: 'loc-1', tenantId: 't1' }) },
      tables: { findFirst: jest.fn().mockResolvedValue({ id: 'table-1', area: { locationId: 'loc-1' } }) },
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

  describe('findById (public read)', () => {
    beforeEach(() => {
      db = makeDb();
      service = new OrderService(db);
    });

    it('baca NotFoundException kad narudžba ne postoji', async () => {
      db.select.mockReturnValue({
        from: jest.fn(() => ({ where: jest.fn(() => q([])) })),
      });
      await expect(service.findById('nema')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('ne vraća narudžbu drugog tenanta kada je zadata tenantId', async () => {
      db.select.mockReturnValue({
        from: jest.fn(() => ({ where: jest.fn(() => q([])) })),
      });
      await expect(service.findById('order-1', 't2')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('setTip', () => {
    beforeEach(() => {
      db = makeDb();
      service = new OrderService(db);
    });

    it('odbija negativnu ili neceo napojnicu', async () => {
      await expect(service.setTip('order-1', -5)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.setTip('order-1', 12.5)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('radi unutar transakcije i uvećava reviziju', async () => {
      const tx = makeTx();
      db = makeDb(tx);
      service = new OrderService(db);
      await service.setTip('order-1', 200);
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
          : makeInsertVoid(),
      );
      db = makeDb(tx);
      service = new OrderService(db);

      const order = await service.create({ tenantId: 't1', locationId: 'loc-1', tableId: 'table-1' });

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
        service.create({ tenantId: 't1', locationId: 'loc-outside' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('odbija sto koji ne pripada lokaciji', async () => {
      const tx = makeTx();
      tx.query.tables.findFirst.mockResolvedValue({ id: 'table-9', area: { locationId: 'other-loc' } });
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(
        service.create({ tenantId: 't1', locationId: 'loc-1', tableId: 'table-9' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('ponavlja generisanje broja kada dodje do unique violation', async () => {
      const tx = makeTx();
      tx.insert = jest.fn((table: any) =>
        table === schema.orders
          ? makeInsertReturning([{ ...tx.orderRow, status: 'open', orderNumber: 1 }])
          : makeInsertVoid(),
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
        table === schema.orderItemModifiers ? makeInsertVoid() : makeInsertReturning([]),
      );
      db = makeDb(tx);
      service = new OrderService(db);

      const result = await service.addItem('order-1', {
        productName: 'Pizza',
        quantity: 2,
        unitPriceMinor: 500,
        taxRateBps: 1000,
      });
      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(result.items).toEqual([]);
    });

    it('odbija proizvod koji ne pripada tenantu narudžbe', async () => {
      const tx = makeTx();
      tx.query.products.findFirst.mockResolvedValue(undefined); // nije iz t1
      db = makeDb(tx);
      service = new OrderService(db);

      await expect(
        service.addItem('order-1', { productId: 'p-outside', productName: 'X', quantity: 1, unitPriceMinor: 100 }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('baca ConflictException kada je narudžba zastarela (expectedRevision)', async () => {
      const tx = makeTx();
      tx.orderRow.revision = 5;
      tx.select = makeSelect((table: any) => (table === schema.orders ? [tx.orderRow] : []));
      db = makeDb(tx);
      service = new OrderService(db);

      await expect(
        service.addItem('order-1', { productName: 'X', quantity: 1, unitPriceMinor: 100 }, undefined, 6),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('is idempotent on a client-supplied id (Phase 2 offline slice 2): a redelivered add-item with an id that already exists is a no-op, even if the order has since closed', async () => {
      const tx = makeTx();
      tx.orderRow.status = 'closed'; // simulates the order having moved on since the first delivery
      tx.select = makeSelect((table: any) =>
        table === schema.orders ? [tx.orderRow] : table === schema.orderItems ? [{ id: 'client-item-1' }] : [],
      );
      db = makeDb(tx);
      service = new OrderService(db);

      const result = await service.addItem('order-1', {
        id: 'client-item-1',
        productName: 'Pizza',
        quantity: 1,
        unitPriceMinor: 500,
      });

      // No new item row inserted, no BadRequestException for the closed order -- the dedup
      // check short-circuits before the status guard, exactly like OrderService.create's own
      // id-based idempotency for order.created.offline redeliveries. `result` reflects the
      // existing state read back via getOrderDetail (the mock's fixed orderItems fixture),
      // not a fresh insert.
      expect(tx.insert).not.toHaveBeenCalledWith(schema.orderItems);
      expect(result.items).toEqual([{ id: 'client-item-1', modifiers: [] }]);
    });
  });

  describe('changeStatus', () => {
    it('baca ConflictException kada je narudžba zastarela (expectedRevision)', async () => {
      const tx = makeTx();
      tx.orderRow.revision = 5;
      tx.select = makeSelect((table: any) => (table === schema.orders ? [tx.orderRow] : []));
      db = makeDb(tx);
      service = new OrderService(db);

      await expect(service.changeStatus('order-1', 'sent', undefined, undefined, 4)).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('omogućava dozvoljen prelaz i beleži istoriju', async () => {
      const tx = makeTx();
      tx.orderRow.status = 'open';
      db = makeDb(tx);
      service = new OrderService(db);

      const result = await service.changeStatus('order-1', 'sent');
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

      const result = await service.list({ locationId: 'loc-1', limit: 25, offset: 50 });
      expect(result).toEqual(rows);
    });

    it('countOrders vraca ukupan broj', async () => {
      db = makeDb();
      db.select.mockReturnValue({
        from: jest.fn(() => ({ where: jest.fn(() => q([{ value: 7 }])) })),
      });
      service = new OrderService(db);

      const total = await service.countOrders({ locationId: 'loc-1' });
      expect(total).toBe(7);
    });
  });

  describe('sendItemsToKitchen', () => {
    it('ne radi nista kada nema pending stavki (itemIds undefined)', async () => {
      const tx = makeTx(); // orderItems → []
      db = makeDb(tx);
      service = new OrderService(db);

      const result = await service.sendItemsToKitchen('order-1', undefined);
      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(result.items).toEqual([]);
      expect(tx.update).not.toHaveBeenCalled();
    });

    it('eksplicitno prazan niz ne salje nista', async () => {
      const tx = makeTx();
      db = makeDb(tx);
      service = new OrderService(db);

      const result = await service.sendItemsToKitchen('order-1', []);
      expect(result.items).toEqual([]);
      expect(tx.update).not.toHaveBeenCalled();
    });

    it('salje pending stavke i prebacuje open → sent uz istoriju', async () => {
      const tx = makeTx();
      const pending = [{ id: 'item-1', orderId: 'order-1', status: 'pending', displayOrder: 1, createdAt: new Date() }];
      tx.select = makeSelect((table: any) =>
        table === schema.orders ? [tx.orderRow] : table === schema.orderItems ? pending : [],
      );
      db = makeDb(tx);
      service = new OrderService(db);

      await service.sendItemsToKitchen('order-1', undefined);
      expect(tx.update).toHaveBeenCalledWith(schema.orderItems); // stavke → sent
      expect(tx.update).toHaveBeenCalledWith(schema.orders); // narudžba → sent
      expect(tx.insert).toHaveBeenCalledWith(schema.orderStatusHistory);
    });

    it('odbija slanje kada je narudzba zatvorena', async () => {
      const tx = makeTx();
      tx.orderRow.status = 'closed';
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(service.sendItemsToKitchen('order-1', undefined)).rejects.toBeInstanceOf(BadRequestException);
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
        table === schema.orders ? [tx.orderRow] : table === schema.orderItems ? alreadySent : [],
      );
      db = makeDb(tx);
      service = new OrderService(db);

      await service.sendItemsToKitchen('order-1', ['item-1', 'item-2'], 'emp-1');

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

      const result = await service.voidItem('order-1', 'item-1', 'greska');
      expect(tx.update).toHaveBeenCalledWith(schema.orderItems);
      expect(tx.insert).toHaveBeenCalledWith(schema.orderStatusHistory);
      expect(result.items).toEqual([]);
    });

    it('baca NotFoundException kada stavka ne postoji', async () => {
      const tx = makeTx();
      tx.update = jest.fn((table: any) =>
        table === schema.orderItems
          ? { set: jest.fn(() => ({ where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([]) })) })) }
          : {
              set: jest.fn(() => ({
                where: jest.fn(() => ({
                  returning: jest.fn().mockResolvedValue([{ id: 'order-1' }]),
                  then: (r: any) => r(undefined),
                })),
              })),
            },
      );
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(service.voidItem('order-1', 'missing')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('odbija ponistavanje kada je narudzba ponistena (voided)', async () => {
      const tx = makeTx();
      tx.orderRow.status = 'voided';
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(service.voidItem('order-1', 'item-1')).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('setPaid', () => {
    it('odbija negativan iznos placanja', async () => {
      db = makeDb();
      service = new OrderService(db);
      await expect(service.setPaid('order-1', -10)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('ne zatvara narudzbu dok nije u potpunosti placena', async () => {
      const tx = makeTx();
      tx.orderRow.totalMinor = 1000;
      tx.orderRow.paidMinor = 0;
      db = makeDb(tx);
      service = new OrderService(db);

      await service.setPaid('order-1', 500);
      expect(tx.insert).not.toHaveBeenCalledWith(schema.orderStatusHistory);
      expect(tx.update).not.toHaveBeenCalledWith(schema.tables);
    });

    it('automatski zatvara narudzbu kada je u potpunosti placena i oslobadja sto', async () => {
      const tx = makeTx();
      tx.orderRow.totalMinor = 1000;
      tx.orderRow.paidMinor = 500;
      db = makeDb(tx);
      service = new OrderService(db);

      await service.setPaid('order-1', 500);
      expect(tx.insert).toHaveBeenCalledWith(schema.orderStatusHistory);
      expect(tx.update).toHaveBeenCalledWith(schema.tables);
    });
  });

  describe('changeStatus edge cases', () => {
    it('odbija nepoznat status', async () => {
      db = makeDb();
      service = new OrderService(db);
      await expect(service.changeStatus('order-1', 'bogus')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('odbija nedozvoljen prelaz (open → served)', async () => {
      const tx = makeTx();
      tx.orderRow.status = 'open';
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(service.changeStatus('order-1', 'served')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('istovetni status ne radi nista (no-op)', async () => {
      const tx = makeTx();
      tx.orderRow.status = 'open';
      db = makeDb(tx);
      service = new OrderService(db);

      const result = await service.changeStatus('order-1', 'open');
      expect(tx.update).not.toHaveBeenCalled();
      expect(result.status).toBe('open');
    });

    it('zatvaranje oslobadja sto i belezi istoriju (sent → closed)', async () => {
      const tx = makeTx();
      tx.orderRow.status = 'sent';
      db = makeDb(tx);
      service = new OrderService(db);

      await service.changeStatus('order-1', 'closed');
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
        service.addItem('order-1', { productName: 'X', quantity: 0, unitPriceMinor: 100 }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('odbija negativnu jedinicnu cenu', async () => {
      const tx = makeTx();
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(
        service.addItem('order-1', { productName: 'X', quantity: 1, unitPriceMinor: -5 }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('odbija popust veci od vrednosti stavke', async () => {
      const tx = makeTx();
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(
        service.addItem('order-1', { productName: 'X', quantity: 2, unitPriceMinor: 100, discountMinor: 300 }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('odbija varijantu koja ne pripada proizvodu', async () => {
      const tx = makeTx();
      tx.query.products.findFirst.mockResolvedValue({ id: 'p1', tenantId: 't1' });
      tx.query.productVariants.findFirst.mockResolvedValue({ id: 'v1', productId: 'other-product' });
      db = makeDb(tx);
      service = new OrderService(db);
      await expect(
        service.addItem('order-1', { productId: 'p1', variantId: 'v1', productName: 'X', quantity: 1, unitPriceMinor: 100 }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('ubacuje modifikatore kada su dati', async () => {
      const tx = makeTx();
      db = makeDb(tx);
      service = new OrderService(db);

      await service.addItem('order-1', {
        productName: 'Pizza',
        quantity: 1,
        unitPriceMinor: 500,
        modifiers: [{ name: 'Extra sir', priceDeltaMinor: 100 }],
      });
      expect(tx.insert).toHaveBeenCalledWith(schema.orderItemModifiers);
    });
  });

  describe('create defaults', () => {
    it('primenjuje podrazumevane vrednosti pri kreiranju', async () => {
      const tx = makeTx();
      tx.insert = jest.fn((table: any) =>
        table === schema.orders ? makeInsertReturning([tx.orderRow]) : makeInsertVoid(),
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
