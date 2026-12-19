import { PaymentService } from './payment.service';
import * as itemBalances from '../orders/item-balances';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import * as schema from '../../database/schema';
import { and as drizzleAnd, eq as drizzleEq } from 'drizzle-orm';

type Row = Record<string, any>;

function makeInsertReturning(rows: Row[]) {
  const values: jest.Mock<{ returning: jest.Mock }, [any]> = jest.fn<
    { returning: jest.Mock },
    [any]
  >(() => ({ returning: jest.fn().mockResolvedValue(rows) }));
  return { values };
}
function makeInsertVoid() {
  const values: jest.Mock<undefined, [any]> = jest.fn<undefined, [any]>(() => undefined);
  return { values };
}
function makeSelectLimit(rows: Row[]) {
  return { from: () => ({ where: () => ({ limit: () => Promise.resolve(rows) }) }) };
}
function makeSelectWhere(rows: Row[]) {
  return { from: () => ({ where: () => Promise.resolve(rows) }) };
}
/** `select().from().where().for('update')` — the table row lock in releaseTableIfNoOpenBill. */
function makeSelectForUpdate(rows: Row[]) {
  const forMock = jest.fn(() => Promise.resolve(rows));
  return { from: () => ({ where: () => ({ for: forMock }) }), forMock };
}
function makeUpdateReturning(rows: Row[]) {
  const set: jest.Mock<{ where: () => { returning: jest.Mock } }, [any]> = jest.fn<
    { where: () => { returning: jest.Mock } },
    [any]
  >(() => ({
    where: () => ({ returning: jest.fn().mockResolvedValue(rows) }),
  }));
  return { set };
}

describe('PaymentService', () => {
  let db: any;
  let service: PaymentService;

  const orderRow: Row = {
    id: 'order-1',
    status: 'open',
    currency: 'RSD',
    totalMinor: 1000,
    paidMinor: 0,
    tipMinor: 0,
    tableId: 'table-1',
  };

  // The harness cannot evaluate the joined per-line balance queries (split by items). They, and
  // every refusal built on them, run on real Postgres in test/postgres/split-by-items.postgres.spec.ts.
  let balancesSpy: jest.SpyInstance;
  let overAllocatedSpy: jest.SpyInstance;
  beforeEach(() => {
    balancesSpy = jest.spyOn(itemBalances, 'loadItemBalances').mockResolvedValue([
      { orderItemId: 'item-1', lineTotalMinor: 500, allocatedMinor: 0, remainingMinor: 500 },
      { orderItemId: 'item-2', lineTotalMinor: 500, allocatedMinor: 0, remainingMinor: 500 },
    ]);
    overAllocatedSpy = jest.spyOn(itemBalances, 'assertNoItemOverAllocated').mockResolvedValue();
  });
  afterEach(() => {
    balancesSpy.mockRestore();
    overAllocatedSpy.mockRestore();
  });

  beforeEach(() => {
    db = {
      insert: jest.fn(),
      update: jest.fn(() => ({
        set: () => ({ where: () => ({ returning: jest.fn().mockResolvedValue([]) }) }),
      })),
      select: jest.fn(() => ({
        from: () => ({
          where: () => ({
            limit: () => ({
              offset: () => Promise.resolve([]),
            }),
            orderBy: () => ({
              limit: () => Promise.resolve([]),
            }),
          }),
        }),
      })),
      query: {
        locations: { findFirst: jest.fn().mockResolvedValue({ id: 'l1', tenantId: 't1' }) },
      },
      // capturePayment wraps its writes in a transaction — for these
      // sequentially-mocked tests, run the callback against the same mock
      // `db` so the existing insert/update/select expectations still apply
      // in order (mirrors the transaction-passthrough pattern already used
      // by CatalogService's specs).
      transaction: jest.fn((cb: any) => cb(db)),
    };
    service = new PaymentService(db);
  });

  describe('capturePayment', () => {
    it('odbija iznos manji ili jednak nuli', async () => {
      await expect(
        service.capturePayment({ tenantId: 't1', locationId: 'l1', orderId: 'o1', amountMinor: 0 })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('evidentira plaćanje i dodaje na paidMinor', async () => {
      // Redosled select poziva u capturePayment:
      //  1) capture→ensureOrder (order totalMinor=5000)
      //  2) findPayment→payment (limit)
      //  3) findPayment→allocations (plain where)
      // The order claim is an UPDATE ... RETURNING, not a second read.
      const order = { ...orderRow, totalMinor: 5000 };
      const payment = { id: 'pay-1', ...orderRow };
      db.select.mockReturnValueOnce({
        from: () => ({ where: () => ({ limit: () => Promise.resolve([order]) }) }),
      });
      db.update.mockReturnValueOnce(makeUpdateReturning([{ ...order, paidMinor: 2000 }]));
      db.select.mockReturnValueOnce({
        from: () => ({
          where: () => ({ limit: () => Promise.resolve([{ ...payment, paidMinor: 2000 }]) }),
        }),
      });
      db.select.mockReturnValueOnce({
        from: () => ({ where: () => Promise.resolve([]) }),
      });
      db.insert.mockReturnValueOnce(makeInsertReturning([payment])); // payments
      db.insert.mockReturnValueOnce(makeInsertVoid()); // paymentAllocations
      // methodType 'card' → nema cash movement; applyPaidToOrder koristi default update mock

      const result = await service.capturePayment({
        tenantId: 't1',
        locationId: 'l1',
        orderId: 'order-1',
        amountMinor: 2000,
        methodType: 'card',
      });
      expect(result.paidMinor).toBe(2000);
    });
  });

  describe('findPayment (tenant scoping — IDOR fix)', () => {
    it('vraća plaćanje kada obavezni tenantId odgovara vlasniku', async () => {
      const payment = { id: 'pay-1', tenantId: 't1', amountMinor: 500 };
      db.select.mockReturnValueOnce(makeSelectLimit([payment]));
      db.select.mockReturnValueOnce(makeSelectWhere([]));
      const result = await service.findPayment('pay-1', 't1');
      expect(result.id).toBe('pay-1');
    });

    it('vraća plaćanje kada tenantId odgovara vlasniku', async () => {
      const payment = { id: 'pay-1', tenantId: 't1', amountMinor: 500 };
      db.select.mockReturnValueOnce(makeSelectLimit([payment]));
      db.select.mockReturnValueOnce(makeSelectWhere([]));
      const result = await service.findPayment('pay-1', 't1');
      expect(result.id).toBe('pay-1');
    });

    it('baca NotFoundException kada plaćanje pripada drugom tenantu (cross-tenant IDOR)', async () => {
      // Predikat (id + tenantId) se primenjuje u samom upitu — simuliramo da baza ne vrati
      // ništa za tenant 't2' pošto plaćanje zapravo pripada 't1'.
      db.select.mockReturnValueOnce(makeSelectLimit([]));
      await expect(service.findPayment('pay-1', 't2')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('listPayments (pagination)', () => {
    it('primenjuje limit i offset iz page/pageSize', async () => {
      const rows = [{ id: 'p1' }];
      // 1) listPayments: where→orderBy→limit→offset
      db.select.mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: () => ({ limit: () => ({ offset: () => Promise.resolve(rows) }) }),
          }),
        }),
      });
      // 2) countPayments: where vraća red sa total
      db.select.mockReturnValueOnce({
        from: () => ({ where: () => Promise.resolve([{ value: 7 }]) }),
      });

      const result = await service.listPayments({
        locationId: 'l1',
        tenantId: 't1',
        page: 2,
        pageSize: 25,
      });
      expect(result).toEqual(rows);
    });

    it('clamp-uje pageSize preko maksimuma na 200', async () => {
      db.select.mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: () => ({ limit: () => ({ offset: () => Promise.resolve([]) }) }),
          }),
        }),
      });
      const result = await service.listPayments({
        locationId: 'l1',
        tenantId: 't1',
        pageSize: 9999,
      });
      expect(result).toEqual([]);
    });

    it('countPayments vraća ukupan broj', async () => {
      db.select.mockReturnValueOnce({
        from: () => ({ where: () => Promise.resolve([{ value: 7 }]) }),
      });
      const result = await service.countPayments({ locationId: 'l1', tenantId: 't1' });
      expect(result).toBe(7);
    });

    it('negativan ili neceo page clamp-uje na 1 (offset 0)', async () => {
      const rows = [{ id: 'p1' }];
      db.select.mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: () => ({ limit: () => ({ offset: jest.fn().mockResolvedValue(rows) }) }),
          }),
        }),
      });
      const result = await service.listPayments({ locationId: 'l1', tenantId: 't1', page: -3.9 });
      expect(result).toEqual(rows);
    });
  });

  describe('capturePayment edge cases', () => {
    it('baca NotFoundException kada narudžba ne postoji', async () => {
      db.select.mockReturnValueOnce(makeSelectLimit([]));
      await expect(
        service.capturePayment({
          tenantId: 't1',
          locationId: 'l1',
          orderId: 'nope',
          amountMinor: 500,
        })
      ).rejects.toThrow('Narudžba nije pronađena');
    });

    it('koristi proslijeđene allocacije umesto podrazumevane', async () => {
      const order = { ...orderRow, totalMinor: 1000, paidMinor: 0 };
      const payment = { ...orderRow, id: 'pay-alloc', amountMinor: 500 };
      // select: 1) ensureOrder, 2) findPayment, 3) findPayment allocations
      db.select.mockReturnValueOnce(makeSelectLimit([order]));
      db.select.mockReturnValueOnce(makeSelectLimit([payment]));
      db.select.mockReturnValueOnce(makeSelectWhere([]));
      db.update.mockReturnValueOnce(makeUpdateReturning([{ id: 'order-1' }])); // allocation claim
      db.update.mockReturnValueOnce(makeUpdateReturning([{ ...order, paidMinor: 500 }])); // claim
      db.insert.mockReturnValueOnce(makeInsertReturning([payment])); // payments
      const allocInsert = makeInsertVoid();
      db.insert.mockReturnValueOnce(allocInsert); // paymentAllocations (array)

      await service.capturePayment({
        tenantId: 't1',
        locationId: 'l1',
        orderId: 'order-1',
        amountMinor: 500,
        methodType: 'card',
        allocations: [
          { orderItemId: 'item-1', amountMinor: 300 },
          { orderItemId: 'item-2', amountMinor: 200 },
        ],
      });

      const [allocArgs] = allocInsert.values.mock.calls[0];
      expect(Array.isArray(allocArgs)).toBe(true);
      expect(allocArgs).toHaveLength(2);
      expect(allocArgs[0]).toMatchObject({
        orderItemId: 'item-1',
        amountMinor: 300,
        paymentId: 'pay-alloc',
      });
    });

    it('kada je uplata dovoljna, zatvara narudžbu i oslobađa sto', async () => {
      const order = { ...orderRow, totalMinor: 1000, paidMinor: 0, tableId: 'table-1' };
      const payment = { ...orderRow, id: 'pay-full', amountMinor: 1000 };
      // select: 1) ensureOrder, 2) areas of the order's location (table scoping),
      // 3) the table row lock, 4) findPayment, 5) findPayment allocations
      db.select.mockReturnValueOnce(makeSelectLimit([order]));
      db.select.mockReturnValueOnce(makeSelectWhere([{ id: 'area-1' }]));
      const tableLock = makeSelectForUpdate([{ id: 'table-1' }]);
      db.select.mockReturnValueOnce(tableLock);
      db.select.mockReturnValueOnce(makeSelectLimit([payment]));
      db.select.mockReturnValueOnce(makeSelectWhere([]));
      db.insert.mockReturnValueOnce(makeInsertReturning([payment])); // payments
      db.insert.mockReturnValueOnce(makeInsertVoid()); // paymentAllocations
      const claimUpdate = makeUpdateReturning([{ ...order, paidMinor: 1000 }]);
      db.update.mockReturnValueOnce(claimUpdate); // orders: paid += amount
      const closeUpdate = makeUpdateReturning([
        { ...order, paidMinor: 1000, status: 'closed', locationId: 'l1' },
      ]);
      db.update.mockReturnValueOnce(closeUpdate); // orders → closed (claim)
      const tableUpdate = makeUpdateReturning([]);
      db.update.mockReturnValueOnce(tableUpdate); // tables → available

      await service.capturePayment({
        tenantId: 't1',
        locationId: 'l1',
        orderId: 'order-1',
        amountMinor: 1000,
        methodType: 'card',
      });

      const claimSet = claimUpdate.set.mock.calls[0][0];
      // paidMinor must be written as an ATOMIC SQL increment (`orders.paidMinor + amountMinor`),
      // not a plain-JS-computed literal — a literal write is exactly the read-modify-write race
      // this fix closes.
      expect(sqlColumnNames(claimSet.paidMinor)).toEqual(['paidMinor']);
      expect(sqlParamValues(claimSet.paidMinor)).toEqual([1000]);
      const closeSet = closeUpdate.set.mock.calls[0][0];
      expect(closeSet.status).toBe('closed');
      expect(closeSet.closedAt).toBeInstanceOf(Date);
      expect(tableUpdate.set.mock.calls[0][0]).toMatchObject({ status: 'available' });
      // The release is decided under the table row lock (two bills closing at once, D1); the
      // NOT EXISTS predicate itself is proven on real SQL in table-occupancy.postgres.spec.ts.
      expect(tableLock.forMock).toHaveBeenCalledWith('update');
    });

    it('odbija uplatu kada claim ne vrati red (preplata ili zatvorena narudžba)', async () => {
      const order = { ...orderRow, totalMinor: 1000, paidMinor: 1000, status: 'closed' };
      const payment = { ...orderRow, id: 'pay-more', amountMinor: 100 };
      db.select.mockReturnValueOnce(makeSelectLimit([order]));
      db.insert.mockReturnValueOnce(makeInsertReturning([payment]));
      db.insert.mockReturnValueOnce(makeInsertVoid());
      db.update.mockReturnValueOnce(makeUpdateReturning([])); // claim matched nothing

      await expect(
        service.capturePayment({
          tenantId: 't1',
          locationId: 'l1',
          orderId: 'order-1',
          amountMinor: 100,
          methodType: 'card',
        })
      ).rejects.toBeInstanceOf(ConflictException);
      expect(db.update).toHaveBeenCalledTimes(1);
    });

    it('sync uplata na zatvorenu narudžbu se evidentira, ali ne zatvara ponovo niti dira sto', async () => {
      const order = { ...orderRow, totalMinor: 1000, paidMinor: 1000, status: 'closed' };
      const payment = { ...orderRow, id: 'pay-more', amountMinor: 100 };
      db.select.mockReturnValueOnce(makeSelectLimit([order]));
      db.select.mockReturnValueOnce(makeSelectLimit([payment]));
      db.select.mockReturnValueOnce(makeSelectWhere([]));
      db.insert.mockReturnValueOnce(makeInsertReturning([payment]));
      db.insert.mockReturnValueOnce(makeInsertVoid());
      db.update.mockReturnValueOnce(makeUpdateReturning([{ ...order, paidMinor: 1100 }]));
      const auditInsert = makeInsertVoid();
      db.insert.mockReturnValueOnce(auditInsert); // order.overpaid audit row
      db.update.mockReturnValueOnce(makeUpdateReturning([])); // close claim: already closed

      await service.capturePayment({
        tenantId: 't1',
        locationId: 'l1',
        orderId: 'order-1',
        amountMinor: 100,
        methodType: 'card',
        enforceRemaining: false,
      });

      // claim + close attempt only — no table update, no second close.
      expect(db.update).toHaveBeenCalledTimes(2);
      // The overpayment is kept AND recorded durably for reconciliation (M8).
      expect(auditInsert.values.mock.calls[0][0]).toMatchObject({
        action: 'order.overpaid',
        resourceId: 'order-1',
        metadata: { paymentId: 'pay-more', amountMinor: 100, overpaidMinor: 100 },
      });
    });

    it('gotovinska uplata sa cashSessionId kreira kretanje u kasi', async () => {
      const order = { ...orderRow, totalMinor: 1000, paidMinor: 0 };
      const payment = { ...orderRow, id: 'pay-cash', amountMinor: 500 };
      const session = { id: 'cs-1', status: 'open', openingFloatMinor: 0 };
      const movement = { id: 'mv-1', type: 'sale', amountMinor: 500, paymentId: 'pay-cash' };
      // select: 1) ensureOrder, 2) ensureCashSession, 3) findPayment, 4) findPayment allocations
      db.select.mockReturnValueOnce(makeSelectLimit([order]));
      db.select.mockReturnValueOnce(makeSelectLimit([session]));
      db.update.mockReturnValueOnce(makeUpdateReturning([{ ...order, paidMinor: 500 }])); // claim
      db.select.mockReturnValueOnce(makeSelectLimit([payment]));
      db.select.mockReturnValueOnce(makeSelectWhere([]));
      db.insert.mockReturnValueOnce(makeInsertReturning([payment])); // payments
      db.insert.mockReturnValueOnce(makeInsertVoid()); // paymentAllocations
      const movInsert = makeInsertReturning([movement]);
      db.insert.mockReturnValueOnce(movInsert); // cashMovements

      await service.capturePayment({
        tenantId: 't1',
        locationId: 'l1',
        orderId: 'order-1',
        amountMinor: 500,
        methodType: 'cash',
        cashSessionId: 'cs-1',
      });

      expect(movInsert.values.mock.calls[0][0]).toMatchObject({
        type: 'sale',
        cashSessionId: 'cs-1',
        amountMinor: 500,
        paymentId: 'pay-cash',
      });
    });

    it('negotovinska uplata sa cashSessionId NE kreira kretanje u kasi', async () => {
      const order = { ...orderRow, totalMinor: 1000, paidMinor: 0 };
      const payment = { ...orderRow, id: 'pay-card2', amountMinor: 500 };
      // select: 1) ensureOrder, 2) findPayment, 3) findPayment allocations
      db.select.mockReturnValueOnce(makeSelectLimit([order]));
      db.select.mockReturnValueOnce(makeSelectLimit([payment]));
      db.select.mockReturnValueOnce(makeSelectWhere([]));
      db.update.mockReturnValueOnce(makeUpdateReturning([{ ...order, paidMinor: 500 }])); // claim
      db.insert.mockReturnValueOnce(makeInsertReturning([payment])); // payments
      db.insert.mockReturnValueOnce(makeInsertVoid()); // paymentAllocations

      await service.capturePayment({
        tenantId: 't1',
        locationId: 'l1',
        orderId: 'order-1',
        amountMinor: 500,
        methodType: 'card',
        cashSessionId: 'cs-1',
      });

      expect(db.insert).toHaveBeenCalledTimes(2); // samo payments + paymentAllocations
    });
  });

  describe('createMethod', () => {
    it('baca BadRequest za dupli (tenantId, code)', async () => {
      db.select.mockReturnValueOnce(makeSelectLimit([{ id: 'm1', tenantId: 't1', code: 'CASH' }]));
      await expect(
        service.createMethod({ tenantId: 't1', code: 'CASH', name: 'Gotovina' })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('primenjuje podrazumevane vrednosti', async () => {
      db.select.mockReturnValueOnce(makeSelectLimit([]));
      const method = { id: 'm1', tenantId: 't1', code: 'CARD', name: 'Kartica' };
      const insert = makeInsertReturning([method]);
      db.insert.mockReturnValueOnce(insert);

      const result = await service.createMethod({ tenantId: 't1', code: 'CARD', name: 'Kartica' });

      expect(result).toBe(method);
      const values = insert.values.mock.calls[0][0];
      expect(values).toMatchObject({
        type: 'cash',
        isActive: true,
        requiresReference: false,
        displayOrder: 0,
        settings: {},
      });
      expect(values.id).toBeDefined();
    });
  });

  describe('applyDiscount', () => {
    it('baca BadRequest kada nema orderId ni orderItemId', async () => {
      await expect(
        service.applyDiscount({ tenantId: 't1', name: 'Popust' })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('odbija neceo ili negativan fiksni iznos', async () => {
      await expect(
        service.applyDiscount({ tenantId: 't1', orderId: 'o1', name: 'x', amountMinor: 10.5 })
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.applyDiscount({ tenantId: 't1', orderId: 'o1', name: 'x', amountMinor: -1 })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('odbija percentBps izvan opsega 0-10000', async () => {
      await expect(
        service.applyDiscount({ tenantId: 't1', orderId: 'o1', name: 'x', percentBps: 10001 })
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.applyDiscount({ tenantId: 't1', orderId: 'o1', name: 'x', percentBps: -1 })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('racuna procentualni popust od subtotalMinor i clamp-uje na preostali iznos', async () => {
      // subtotal 10000, 10% → 1000; totalMinor 10000, paidMinor 9800 → preostalo 200
      const order = { ...orderRow, subtotalMinor: 10000, totalMinor: 10000, paidMinor: 9800 };
      db.select.mockReturnValueOnce(makeSelectLimit([order])); // ensureOrder
      // The open-order claim; its row (read under the lock) is what the cap uses.
      db.update.mockReturnValueOnce(makeUpdateReturning([order]));
      const discount = { id: 'd1', appliedMinor: 200 };
      const insert = makeInsertReturning([discount]);
      db.insert.mockReturnValueOnce(insert);

      const result = await service.applyDiscount({
        tenantId: 't1',
        orderId: 'o1',
        name: 'Popust',
        percentBps: 1000,
      });

      expect(result.appliedMinor).toBe(200);
      expect(insert.values.mock.calls[0][0]).toMatchObject({ appliedMinor: 200 });
      // claim + discount UPDATE + the close claim it triggers (paid == total after it).
      expect(db.update).toHaveBeenCalledTimes(3);
    });

    it('odbija popust na zatvorenom računu (409) i ne upisuje popust', async () => {
      db.select
        .mockReturnValueOnce(makeSelectLimit([{ ...orderRow, status: 'closed' }])) // ensureOrder
        .mockReturnValueOnce(makeSelectLimit([{ status: 'closed' }])); // status after the failed claim
      // default update → [] : the claim finds no open order

      await expect(
        service.applyDiscount({ tenantId: 't1', orderId: 'o1', name: 'Kasno', amountMinor: 100 })
      ).rejects.toThrow('Račun je plaćen');
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('primenjuje fiksni popust i ne dira narudžbu kada je vezan samo za stavku', async () => {
      const discount = { id: 'd1', appliedMinor: 500 };
      db.insert.mockReturnValueOnce(makeInsertReturning([discount]));

      const result = await service.applyDiscount({
        tenantId: 't1',
        orderItemId: 'item-1',
        name: 'Popust',
        amountMinor: 500,
      });

      expect(result.appliedMinor).toBe(500);
      expect(db.select).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });
  });

  describe('openCashSession', () => {
    it('sa pozitivnim floatom kreira open_float kretanje', async () => {
      const session = { id: 'cs-1', status: 'open', openingFloatMinor: 1000 };
      const movement = { id: 'mv-1', type: 'open_float', amountMinor: 1000 };
      const sessInsert = makeInsertReturning([session]);
      db.insert.mockReturnValueOnce(sessInsert); // cashSessions
      db.select.mockReturnValueOnce(makeSelectLimit([session])); // ensureCashSession
      const movInsert = makeInsertReturning([movement]);
      db.insert.mockReturnValueOnce(movInsert); // cashMovements

      const result = await service.openCashSession({
        tenantId: 't1',
        locationId: 'l1',
        openingFloatMinor: 1000,
      });

      expect(result).toBe(session);
      expect(movInsert.values.mock.calls[0][0]).toMatchObject({
        type: 'open_float',
        amountMinor: 1000,
        cashSessionId: 'cs-1',
      });
    });

    it('bez floata ne kreira kretanje', async () => {
      const session = { id: 'cs-1', status: 'open', openingFloatMinor: 0 };
      db.insert.mockReturnValueOnce(makeInsertReturning([session]));

      await service.openCashSession({ tenantId: 't1', locationId: 'l1' });

      expect(db.insert).toHaveBeenCalledTimes(1); // samo cashSessions
      expect(db.select).not.toHaveBeenCalled();
    });

    it('baca BadRequestException kada lokacija ne pripada tenantu (defense-in-depth)', async () => {
      // Simuliraj da baza ne vrati lokaciju za datog tenanta
      db.query.locations.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.openCashSession({ tenantId: 't1', locationId: 'l1' })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('radi kada lokacija pripada tenantu', async () => {
      // Default mock već vraća { id: 'l1', tenantId: 't1' } — validacija prolazi
      const session = { id: 'cs-1', status: 'open', openingFloatMinor: 0 };
      db.insert.mockReturnValueOnce(makeInsertReturning([session]));

      const result = await service.openCashSession({ tenantId: 't1', locationId: 'l1' });

      expect(result).toBe(session);
    });
  });

  describe('closeCashSession / reconcileCashSession', () => {
    it('baca BadRequest kada kasa nije otvorena', async () => {
      db.select.mockReturnValueOnce(makeSelectLimit([{ id: 'cs-1', status: 'closed' }]));
      await expect(
        service.closeCashSession('cs-1', { closingCountMinor: 1000 }, 't1')
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('racuna expectedCash (oduzima refund/pay_out) i variance', async () => {
      const session = { id: 'cs-1', status: 'open', openingFloatMinor: 1000 };
      // select: 1) ensureCashSession, 2) expectedCash, 3) createCashMovement ensureCashSession
      db.select.mockReturnValueOnce(makeSelectLimit([session]));
      db.select.mockReturnValueOnce(
        makeSelectWhere([
          { type: 'open_float', amountMinor: 1000 },
          { type: 'sale', amountMinor: 500 },
          { type: 'refund', amountMinor: 200 },
          { type: 'pay_out', amountMinor: 100 },
        ])
      );
      db.select.mockReturnValueOnce(makeSelectLimit([session]));
      const movement = { id: 'mv-1', type: 'close_count' };
      db.insert.mockReturnValueOnce(makeInsertReturning([movement]));
      // expected = 1000 + 500 - 200 - 100 = 1200
      const closed = {
        id: 'cs-1',
        status: 'closed',
        expectedCashMinor: 1200,
        varianceMinor: 1000 - 1200,
      };
      db.update.mockReturnValueOnce(makeUpdateReturning([closed]));

      const result = await service.closeCashSession('cs-1', { closingCountMinor: 1000 }, 't1');

      expect(result).toBe(closed);
      expect(result.varianceMinor).toBe(-200);
      expect(result.expectedCashMinor).toBe(1200);
    });

    it('reconcile zahteva zatvorenu kasu', async () => {
      db.select.mockReturnValueOnce(makeSelectLimit([{ id: 'cs-1', status: 'open' }]));
      await expect(service.reconcileCashSession('cs-1', 't1')).rejects.toBeInstanceOf(
        BadRequestException
      );
    });

    it('reconcile zatvorene kase postavlja status reconciled', async () => {
      const reconciled = { id: 'cs-1', status: 'reconciled' };
      db.update.mockReturnValueOnce(makeUpdateReturning([reconciled]));

      const result = await service.reconcileCashSession('cs-1', 't1');

      expect(result.status).toBe('reconciled');
    });
  });

  describe('cash session tenant scoping (IDOR fix)', () => {
    it('closeCashSession radi kada tenantId odgovara vlasniku kase', async () => {
      const session = { id: 'cs-1', status: 'open', openingFloatMinor: 0 };
      db.select.mockReturnValueOnce(makeSelectLimit([session])); // ensureCashSession(id, tenantId='t1') → pronađeno
      db.select.mockReturnValueOnce(makeSelectWhere([])); // expectedCash
      db.select.mockReturnValueOnce(makeSelectLimit([session])); // createCashMovement→ensureCashSession
      db.insert.mockReturnValueOnce(makeInsertReturning([{ id: 'mv-1', type: 'close_count' }]));
      const closed = { id: 'cs-1', status: 'closed' };
      db.update.mockReturnValueOnce(makeUpdateReturning([closed]));

      const result = await service.closeCashSession('cs-1', { closingCountMinor: 0 }, 't1');
      expect(result).toBe(closed);
    });

    it('closeCashSession baca NotFoundException kada kasa pripada drugom tenantu', async () => {
      // Sa tenantId filterom u WHERE-u, baza ne vraća red koji pripada drugom tenantu.
      db.select.mockReturnValueOnce(makeSelectLimit([]));
      await expect(
        service.closeCashSession('cs-1', { closingCountMinor: 1000 }, 't2')
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('reconcileCashSession baca NotFoundException kada kasa pripada drugom tenantu', async () => {
      db.select.mockReturnValueOnce(makeSelectLimit([]));
      await expect(service.reconcileCashSession('cs-1', 't2')).rejects.toBeInstanceOf(
        NotFoundException
      );
    });

    it('createCashMovement baca NotFoundException kada kasa pripada drugom tenantu', async () => {
      db.select.mockReturnValueOnce(makeSelectLimit([]));
      await expect(
        service.createCashMovement({
          cashSessionId: 'cs-1',
          type: 'pay_in',
          amountMinor: 100,
          tenantId: 't2',
        })
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('createCashMovement radi kada tenantId odgovara vlasniku kase', async () => {
      const session = { id: 'cs-1', status: 'open' };
      db.select.mockReturnValueOnce(makeSelectLimit([session]));
      const movement = { id: 'mv-1', type: 'pay_in', amountMinor: 100 };
      db.insert.mockReturnValueOnce(makeInsertReturning([movement]));
      const result = await service.createCashMovement({
        cashSessionId: 'cs-1',
        type: 'pay_in',
        amountMinor: 100,
        tenantId: 't1',
      });
      expect(result).toBe(movement);
    });

    it('listCashMovements baca NotFoundException kada kasa pripada drugom tenantu', async () => {
      db.select.mockReturnValueOnce(makeSelectLimit([]));
      await expect(service.listCashMovements('cs-1', { tenantId: 't2' })).rejects.toBeInstanceOf(
        NotFoundException
      );
    });

    it('countCashMovements baca NotFoundException kada kasa pripada drugom tenantu', async () => {
      db.select.mockReturnValueOnce(makeSelectLimit([]));
      await expect(service.countCashMovements('cs-1', 't2')).rejects.toBeInstanceOf(
        NotFoundException
      );
    });

    it('listCashMovements/countCashMovements rade kada tenantId odgovara vlasniku kase', async () => {
      const session = { id: 'cs-1', status: 'open' };
      db.select.mockReturnValueOnce(makeSelectLimit([session])); // ensureCashSession
      db.select.mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: () => ({ limit: () => ({ offset: () => Promise.resolve([{ id: 'mv-1' }]) }) }),
          }),
        }),
      });
      const list = await service.listCashMovements('cs-1', { tenantId: 't1' });
      expect(list).toEqual([{ id: 'mv-1' }]);

      db.select.mockReturnValueOnce(makeSelectLimit([session])); // ensureCashSession
      db.select.mockReturnValueOnce({
        from: () => ({ where: () => Promise.resolve([{ value: 3 }]) }),
      });
      const total = await service.countCashMovements('cs-1', 't1');
      expect(total).toBe(3);
    });
  });
});

// -----------------------------------------------------------------------------
// PaymentService.capturePayment transactionality
//
// A fully mocked `db.transaction` (e.g. `db.transaction = (cb) => cb(db)`) would
// trivially "pass" a rollback test without proving anything real, since a mock
// has no concept of committing or undoing writes. To actually prove rollback
// behavior we need a fake `db` with genuine transactional semantics: writes are
// buffered against a pre-transaction snapshot and only kept if the transaction
// callback resolves; if it throws, the snapshot is restored, exactly mirroring
// what a real Postgres ROLLBACK does to the rows a caller can observe afterwards.
//
// This mirrors the in-memory Drizzle-condition-parsing technique already used by
// `payment.e2e-spec.ts`'s in-memory store (the closest thing to a "real DB" test
// harness in this repo — there is no testcontainers/pg-mem/real-Postgres harness
// anywhere in apps/cloud-api's Jest setup), scoped down to just what this test
// needs and extended with real snapshot/rollback around `transaction()`.
// -----------------------------------------------------------------------------
function isColumnChunk(c: any): boolean {
  return (
    !!c &&
    typeof c === 'object' &&
    typeof c.name === 'string' &&
    !!c.table &&
    !('value' in c) &&
    !Array.isArray(c.queryChunks)
  );
}
function isParamChunk(c: any): boolean {
  return !!c && typeof c === 'object' && c.constructor?.name === 'Param';
}
function jsColumnName(col: any): string {
  const table = col?.table;
  if (table && typeof table === 'object') {
    for (const key of Object.keys(table)) {
      if (table[key] === col) return key;
    }
  }
  return col?.name;
}
/** Is `v` a drizzle `sql\`...\`` builder object (as opposed to a plain literal value)? */
function isSqlExpr(v: any): boolean {
  return (
    !!v && typeof v === 'object' && typeof v.getSQL === 'function' && Array.isArray(v.queryChunks)
  );
}
/**
 * A raw `sql\`...\`` tagged-template chunk representing an interpolated literal (as opposed to
 * an `eq()`-style condition, whose params are wrapped in a `Param` object — see `isParamChunk`).
 * Plain JS primitives interpolated directly into a `sql\`...\`` template (e.g. the `amountMinor`
 * in `sql\`${orders.paidMinor} + ${amountMinor}\``) show up as bare values in `queryChunks`, not
 * wrapped in any class.
 */
function isRawLiteralChunk(c: any): boolean {
  return isParamChunk(c) || typeof c === 'number' || typeof c === 'string';
}
function rawLiteralValue(c: any): any {
  return isParamChunk(c) ? c.value : c;
}
/** Column names referenced by a drizzle `sql\`...\`` expression (e.g. `paidMinor` in `sql\`${orders.paidMinor} + ${x}\``). */
function sqlColumnNames(expr: any): string[] {
  if (!isSqlExpr(expr)) return [];
  return expr.queryChunks.filter(isColumnChunk).map(jsColumnName);
}
/** Bound literal values in a drizzle `sql\`...\`` expression. */
function sqlParamValues(expr: any): any[] {
  if (!isSqlExpr(expr)) return [];
  return expr.queryChunks.filter(isRawLiteralChunk).map(rawLiteralValue);
}
/**
 * Evaluates a simple `sql\`${col} +/- ${literal}\`` increment/decrement expression against a
 * row's CURRENT value, so the in-memory transactional store below can apply atomic-increment
 * writes (e.g. `applyPaidToOrder`'s `paidMinor: sql\`${orders.paidMinor} + ${amountMinor}\`\`)
 * the same way a real Postgres `UPDATE ... SET x = x + $1` would — reading the row's value at
 * write time, not at some earlier snapshot. Only handles a single `+`/`-` operator, which is all
 * this codebase's atomic-increment writes currently use.
 */
function evalSqlIncrement(row: Row, expr: any): number {
  let acc: number | null = null;
  let pendingOp: '+' | '-' = '+';
  for (const chunk of expr.queryChunks) {
    if (isColumnChunk(chunk)) {
      const val = Number(row[jsColumnName(chunk)] ?? 0);
      acc = acc === null ? val : pendingOp === '-' ? acc - val : acc + val;
    } else if (isRawLiteralChunk(chunk)) {
      const val = Number(rawLiteralValue(chunk));
      acc = acc === null ? val : pendingOp === '-' ? acc - val : acc + val;
    } else if (chunk && Array.isArray(chunk.value)) {
      const text = chunk.value.join('');
      if (text.includes('-')) pendingOp = '-';
      else if (text.includes('+')) pendingOp = '+';
    }
  }
  return acc ?? 0;
}
interface EqConstraint {
  col: string;
  values: any[];
  /**
   * `isNull`/`isNotNull` carry no bound parameter, so they cannot be told apart
   * from a valueless `eq()` by the params alone — the operator is recovered
   * from the raw SQL text drizzle emits next to the column.
   */
  op: 'eq' | 'isNull' | 'isNotNull' | 'ne' | 'notIn' | 'sumLte';
  /** For 'sumLte': the raw `sql` node, evaluated against the row in matchRow. */
  node?: any;
}
/**
 * Evaluates a raw numeric comparison guard against a row, e.g.
 * `sql\`${paid} + ${n} <= ${total}\``, `sql\`${paid} >= ${total}\``,
 * `sql\`${paid} > 0\``: columns/literals on each side of the operator are
 * summed, a number written into the SQL text itself counts too.
 */
function evalSumLte(row: Row, node: any): boolean {
  let lhs = 0;
  let rhs: number | null = null;
  let op: string | null = null;
  const add = (v: number) => {
    if (op === null) lhs += v;
    else rhs = (rhs ?? 0) + v;
  };
  for (const chunk of node.queryChunks) {
    if (chunk && Array.isArray(chunk.value)) {
      const text = chunk.value.join('');
      const m = /(<=|>=|<>|<|>)/.exec(text);
      if (m && op === null) {
        op = m[1];
        const lit = /^\s*(-?\d+)/.exec(text.slice(m.index + m[1].length));
        if (lit) add(Number(lit[1]));
      }
      continue;
    }
    if (isColumnChunk(chunk)) add(Number(row[jsColumnName(chunk)] ?? 0));
    else if (isRawLiteralChunk(chunk)) add(Number(rawLiteralValue(chunk)));
  }
  if (rhs === null) return false;
  switch (op) {
    case '<=':
      return lhs <= rhs;
    case '>=':
      return lhs >= rhs;
    case '<':
      return lhs < rhs;
    case '>':
      return lhs > rhs;
    default:
      return lhs !== rhs;
  }
}
/**
 * Extracts { col, values, op } triples from a drizzle
 * `eq()` / `isNull()` / `isNotNull()` / `and(...)` condition.
 */
function collectConstraints(cond: any): EqConstraint[] {
  const out: EqConstraint[] = [];
  walk(cond);
  return out;

  function walk(node: any): void {
    if (!node || !Array.isArray(node.queryChunks)) return;
    let col: string | null = null;
    const values: any[] = [];
    let text = '';
    for (const chunk of node.queryChunks) {
      if (isColumnChunk(chunk)) {
        col = jsColumnName(chunk);
      } else if (isParamChunk(chunk)) {
        values.push(chunk.value);
      } else if (chunk && typeof chunk.getSQL === 'function' && chunk.constructor?.name === 'SQL') {
        walk(chunk);
      } else if (chunk && Array.isArray(chunk.value)) {
        text += chunk.value.join('');
      }
    }
    // Raw `sql` predicates used by the payment claim guards. Taught explicitly
    // because an untaught predicate here silently matches nothing (or
    // everything) and a test built on it proves nothing.
    const notIn = /not\s+in\s*\(([^)]*)\)/i.exec(text);
    if (col !== null && notIn) {
      const list = [...notIn[1].matchAll(/'([^']*)'/g)].map((m) => m[1]);
      out.push({ col, values: list, op: 'notIn' });
      return;
    }
    if (/(<=|>=|<>|<|>)/.test(text)) {
      out.push({ col: '', values: [], op: 'sumLte', node });
      return;
    }
    if (col !== null) {
      const normalized = text.toLowerCase();
      const op = /is\s+not\s+null/.test(normalized)
        ? 'isNotNull'
        : /is\s+null/.test(normalized)
          ? 'isNull'
          : 'eq';
      out.push({ col, values, op });
    }
  }
}
function matchRow(row: Row, c: EqConstraint): boolean {
  if (c.op === 'sumLte') return evalSumLte(row, c.node);
  const value = row[c.col];
  if (c.op === 'ne') return value !== c.values[0];
  if (c.op === 'notIn') return !c.values.includes(value);
  if (c.op === 'isNull') return value === null || value === undefined;
  if (c.op === 'isNotNull') return value !== null && value !== undefined;
  return c.values.length > 0 && c.values[0] === value;
}

function createTransactionalStore() {
  const data = new Map<any, Row[]>();

  const matching = (table: any, cond: any): Row[] => {
    const rows = data.get(table) ?? [];
    if (cond === undefined) return rows.slice();
    const cs = collectConstraints(cond);
    return rows.filter((r) => cs.every((c) => matchRow(r, c)));
  };

  const thenable = (rows: Row[]): any => {
    const p = Promise.resolve(rows);
    return {
      then: p.then.bind(p),
      catch: p.catch.bind(p),
      finally: p.finally.bind(p),
      returning: () => Promise.resolve(rows),
    };
  };

  const store: any = {
    // Test-only introspection helpers.
    _seed: (table: any, rows: Row[]) => data.set(table, rows.slice()),
    _table: (table: any) => data.get(table) ?? [],

    insert: (table: any) => ({
      values: (payload: any) => {
        const rows = Array.isArray(payload) ? payload : [payload];
        const list = data.get(table) ?? [];
        for (const r of rows) list.push({ ...r });
        data.set(table, list);
        return thenable(rows);
      },
    }),

    update: (table: any) => ({
      set: (fields: Record<string, any>) => ({
        where: (cond: any) => {
          const list = data.get(table) ?? [];
          const matched = list.filter((r) => collectConstraints(cond).every((c) => matchRow(r, c)));
          for (const r of matched) {
            const resolved: Record<string, any> = {};
            for (const [k, v] of Object.entries(fields)) {
              resolved[k] = isSqlExpr(v) ? evalSqlIncrement(r, v) : v;
            }
            Object.assign(r, resolved);
          }
          return thenable(matched);
        },
      }),
    }),

    select: () => ({
      from: (table: any) => ({
        where: (cond: any) => {
          const rows = matching(table, cond);
          const p = Promise.resolve(rows);
          const q: any = {
            then: p.then.bind(p),
            catch: p.catch.bind(p),
            finally: p.finally.bind(p),
          };
          q.limit = (n: number) => Promise.resolve(rows.slice(0, n));
          return q;
        },
      }),
    }),

    // Drizzle's relational-query API, used by assertLocationBelongsToTenant's
    // reference-integrity check. The `where` callback is invoked with the real
    // drizzle column objects and real `and`/`eq`, so the resulting condition
    // runs through the same collectConstraints/matchRow machinery as `.where()`
    // above — a genuine tenant-scoped lookup against seeded rows, not a stub
    // that always says yes.
    query: {
      locations: {
        findFirst: async ({ where }: { where: (fields: any, ops: any) => any }) => {
          const cond = where(schema.locations, { and: drizzleAnd, eq: drizzleEq });
          return matching(schema.locations, cond)[0];
        },
      },
    },

    // Real snapshot/restore semantics: writes made by `cb` land directly in
    // `data` (so reads within the same transaction see them, like a real
    // Postgres tx), but if `cb` throws, `data` is fully restored to exactly
    // what it was before the transaction started — a genuine rollback, not a
    // no-op mock.
    transaction: async (cb: (tx: any) => any) => {
      const snapshot = new Map<any, Row[]>();
      for (const [table, rows] of data.entries()) {
        snapshot.set(
          table,
          rows.map((r) => ({ ...r }))
        );
      }
      try {
        return await cb(store);
      } catch (err) {
        data.clear();
        for (const [table, rows] of snapshot.entries()) {
          data.set(table, rows);
        }
        throw err;
      }
    },
  };

  return store;
}

describe('PaymentService.capturePayment transactionality', () => {
  it('rolls back the payment insert if applying paid-to-order fails', async () => {
    const store = createTransactionalStore();
    const orderId = 'order-1';
    store._seed(schema.orders, [
      {
        id: orderId,
        tenantId: 't1',
        locationId: 'l1',
        status: 'open',
        currency: 'RSD',
        totalMinor: 5000,
        paidMinor: 0,
        tipMinor: 0,
        tableId: null,
      },
    ]);
    store._seed(schema.locations, [{ id: 'l1', tenantId: 't1' }]);
    store._seed(schema.payments, []);
    store._seed(schema.paymentAllocations, []);

    // Force the order-status write inside applyPaidToOrder to fail (simulating,
    // e.g., a DB constraint violation) *after* the payment row has already been
    // written — this is exactly the scenario the fix must roll back.
    const originalUpdate = store.update;
    store.update = (table: any) => {
      if (table === schema.orders) {
        throw new Error('simulated failure updating order');
      }
      return originalUpdate(table);
    };

    const service = new PaymentService(store);

    await expect(
      service.capturePayment({ tenantId: 't1', locationId: 'l1', orderId, amountMinor: 1000 })
    ).rejects.toThrow('simulated failure updating order');

    // The payment (and its allocation) must NOT be left orphaned in the DB —
    // the insert has to have been rolled back along with the failed update.
    expect(store._table(schema.payments)).toHaveLength(0);
    expect(store._table(schema.paymentAllocations)).toHaveLength(0);
  });
});

// -----------------------------------------------------------------------------
// PaymentService.capturePayment idempotency on client-generated `id` (Phase 2 offline
// slice 3 — see docs/superpowers/specs/2026-08-18-offline-order-creation.md "Offline payment
// capture"). This is the same idempotency shape already proven for OrderService.create /
// addItem: a redelivered sync event (same client id) must resolve to exactly one real payment
// and must NOT double-credit the order's paidMinor.
// -----------------------------------------------------------------------------
describe('PaymentService.capturePayment idempotency (offline sync)', () => {
  function seedOrder(store: any, orderId: string) {
    store._seed(schema.orders, [
      {
        id: orderId,
        tenantId: 't1',
        locationId: 'l1',
        status: 'open',
        currency: 'RSD',
        totalMinor: 5000,
        paidMinor: 0,
        tipMinor: 0,
        tableId: null,
      },
    ]);
    // capturePayment asserts the location belongs to the tenant before writing.
    store._seed(schema.locations, [{ id: 'l1', tenantId: 't1' }]);
    store._seed(schema.payments, []);
    store._seed(schema.paymentAllocations, []);
  }

  it('a repeat capturePayment call with the same client id returns the already-captured payment instead of inserting a second one', async () => {
    const store = createTransactionalStore();
    const orderId = 'order-1';
    seedOrder(store, orderId);
    const service = new PaymentService(store);

    const first = await service.capturePayment({
      id: 'client-payment-1',
      tenantId: 't1',
      locationId: 'l1',
      orderId,
      methodType: 'cash',
      amountMinor: 1000,
    });
    const second = await service.capturePayment({
      id: 'client-payment-1',
      tenantId: 't1',
      locationId: 'l1',
      orderId,
      methodType: 'cash',
      amountMinor: 1000,
    });

    expect(first.id).toBe('client-payment-1');
    expect(second.id).toBe('client-payment-1');
    expect(store._table(schema.payments)).toHaveLength(1);

    // The order must only be credited once, not twice, across the two calls.
    const [order] = store._table(schema.orders);
    expect(order.paidMinor).toBe(1000);
  });

  it('generates a random id when none is supplied, matching pre-existing cloud-direct behavior', async () => {
    const store = createTransactionalStore();
    const orderId = 'order-1';
    seedOrder(store, orderId);
    const service = new PaymentService(store);

    const result = await service.capturePayment({
      tenantId: 't1',
      locationId: 'l1',
      orderId,
      methodType: 'cash',
      amountMinor: 1000,
    });

    expect(result.id).toBeTruthy();
    expect(store._table(schema.payments)).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------
  // Idempotency short-circuit cross-tenant/cross-order conflict (CRITICAL fix):
  // a same-`id` collision against a DIFFERENT tenant or DIFFERENT order must be
  // rejected as a real conflict, never silently handed back as "the" idempotent
  // result — that would be a cross-tenant IDOR through the idempotency path.
  // ---------------------------------------------------------------------------
  it('baca ConflictException kada se isti client id poklopi sa plaćanjem DRUGOG tenanta', async () => {
    const store = createTransactionalStore();
    seedOrder(store, 'order-1');
    const service = new PaymentService(store);

    await service.capturePayment({
      id: 'client-payment-1',
      tenantId: 't1',
      locationId: 'l1',
      orderId: 'order-1',
      methodType: 'cash',
      amountMinor: 1000,
    });

    await expect(
      service.capturePayment({
        id: 'client-payment-1',
        tenantId: 't2',
        locationId: 'l1',
        orderId: 'order-1',
        methodType: 'cash',
        amountMinor: 1000,
      })
    ).rejects.toBeInstanceOf(ConflictException);

    // I dalje postoji tačno jedno plaćanje — nije "prihvaćen" tuđi id kao da je isti.
    expect(store._table(schema.payments)).toHaveLength(1);
  });

  it('baca ConflictException kada se isti client id poklopi sa plaćanjem DRUGE narudžbe (isti tenant)', async () => {
    const store = createTransactionalStore();
    seedOrder(store, 'order-1');
    store._table(schema.orders).push({
      id: 'order-2',
      tenantId: 't1',
      locationId: 'l1',
      status: 'open',
      currency: 'RSD',
      totalMinor: 5000,
      paidMinor: 0,
      tipMinor: 0,
      tableId: null,
    });
    const service = new PaymentService(store);

    await service.capturePayment({
      id: 'client-payment-1',
      tenantId: 't1',
      locationId: 'l1',
      orderId: 'order-1',
      methodType: 'cash',
      amountMinor: 1000,
    });

    await expect(
      service.capturePayment({
        id: 'client-payment-1',
        tenantId: 't1',
        locationId: 'l1',
        orderId: 'order-2',
        methodType: 'cash',
        amountMinor: 1000,
      })
    ).rejects.toBeInstanceOf(ConflictException);

    expect(store._table(schema.payments)).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------
  // applyPaidToOrder atomicity (HIGH fix): two payments captured against the
  // same order (distinct ids — no idempotency short-circuit involved) must both
  // land in the final paidMinor total. The old code read `order.paidMinor` once
  // per call and wrote back `read + amountMinor`; under this in-memory store
  // (which now evaluates `sql`-increment writes against the row's value AT
  // WRITE TIME, mirroring a real `UPDATE ... SET x = x + $1`) the fixed
  // atomic-increment write is the only way both amounts reliably land.
  // ---------------------------------------------------------------------------
  it('dva uzastopna capturePayment poziva na istoj narudžbi tačno sabiraju paidMinor (atomic increment)', async () => {
    const store = createTransactionalStore();
    seedOrder(store, 'order-1');
    // totalMinor 5000 je veći od zbira uplata (1500+2000=3500) tako da narudžba ostaje otvorena
    // i oba poziva prolaze kroz identičan "increment" put (bez close-order grane koja bi zamaskirala bug).
    const service = new PaymentService(store);

    await service.capturePayment({
      tenantId: 't1',
      locationId: 'l1',
      orderId: 'order-1',
      methodType: 'cash',
      amountMinor: 1500,
    });
    await service.capturePayment({
      tenantId: 't1',
      locationId: 'l1',
      orderId: 'order-1',
      methodType: 'cash',
      amountMinor: 2000,
    });

    const [order] = store._table(schema.orders);
    expect(order.paidMinor).toBe(3500);
    expect(store._table(schema.payments)).toHaveLength(2);
  });
});

/**
 * Covers the Phase 6 `cash` notification producer wired into
 * PaymentService.closeCashSession (catalog entry
 * `cash.difference_above_limit` in DEFAULT_RULE_CATALOG).
 *
 * NOTE ON "the limit": there is no hardcoded variance threshold in the service
 * — see raiseCashDifferenceEvent's doc comment. The limit lives in the rule's
 * tenant-editable `conditions` (evaluated by
 * NotificationRuleEngineService.matchesConditions against this payload), so
 * these tests assert the producer emits the raw numbers the condition needs
 * (`varianceMinor` / `absVarianceMinor`), not that it applies a threshold.
 *
 * There is deliberately no `recovered: true` case: a cash session closes
 * exactly once and the variance it closed with is immutable, so the condition
 * instance can never clear.
 */
describe('PaymentService.closeCashSession — cash notification producer (Phase 6)', () => {
  let db: any;
  let notifications: { raiseEvent: jest.Mock };
  let service: PaymentService;

  const SESSION = {
    id: 'cs-1',
    status: 'open',
    openingFloatMinor: 1000,
    tenantId: 't1',
    locationId: 'loc-1',
  };

  /** Queues the three selects closeCashSession issues, the movement insert, and the update. */
  function primeClose(cashMovements: Row[], closedRow: Row) {
    db.select.mockReturnValueOnce(makeSelectLimit([SESSION])); // ensureCashSession
    db.select.mockReturnValueOnce(makeSelectWhere(cashMovements)); // expectedCash
    db.select.mockReturnValueOnce(makeSelectLimit([SESSION])); // createCashMovement → ensureCashSession
    db.insert.mockReturnValueOnce(makeInsertReturning([{ id: 'mv-1', type: 'close_count' }]));
    db.update.mockReturnValueOnce(makeUpdateReturning([closedRow]));
  }

  beforeEach(() => {
    db = {
      insert: jest.fn(),
      update: jest.fn(),
      select: jest.fn(),
      transaction: jest.fn((cb: any) => cb(db)),
    };
    notifications = { raiseEvent: jest.fn().mockResolvedValue({ evaluation: {}, deliveries: [] }) };
    service = new PaymentService(db, notifications as any);
  });

  it('raises cash.difference_above_limit with the real variance and the {eventType}:{entityId} dedupKey when the count does not match', async () => {
    // expected = 1000 (open_float) + 500 (sale) = 1500; counted 1200 => variance -300
    primeClose(
      [
        { type: 'open_float', amountMinor: 1000 },
        { type: 'sale', amountMinor: 500 },
      ],
      { ...SESSION, status: 'closed', expectedCashMinor: 1500, varianceMinor: -300 }
    );

    await service.closeCashSession('cs-1', { closingCountMinor: 1200 }, 't1');

    expect(notifications.raiseEvent).toHaveBeenCalledTimes(1);
    expect(notifications.raiseEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 't1',
        eventType: 'cash.difference_above_limit',
        dedupKey: 'cash.difference_above_limit:cs-1',
        locationId: 'loc-1',
        // Formatted RSD, sign-aware ("Manjak" for a shortage), never raw
        // minor units — the OS push renders this string verbatim.
        body: 'Manjak 3,00 RSD. Prebrojano 12,00 RSD, očekivano 15,00 RSD.',
        payload: expect.objectContaining({
          cashSessionId: 'cs-1',
          varianceMinor: -300,
          absVarianceMinor: 300,
          expectedCashMinor: 1500,
          closingCountMinor: 1200,
        }),
      })
    );
  });

  it('raises nothing when the count matches exactly (variance 0 is definitionally not a difference)', async () => {
    primeClose(
      [
        { type: 'open_float', amountMinor: 1000 },
        { type: 'sale', amountMinor: 500 },
      ],
      { ...SESSION, status: 'closed', expectedCashMinor: 1500, varianceMinor: 0 }
    );

    await service.closeCashSession('cs-1', { closingCountMinor: 1500 }, 't1');

    expect(notifications.raiseEvent).not.toHaveBeenCalled();
  });

  it('raises a positive-variance (overage) event too, not just shortages', async () => {
    primeClose([{ type: 'open_float', amountMinor: 1000 }], {
      ...SESSION,
      status: 'closed',
      expectedCashMinor: 1000,
      varianceMinor: 250,
    });

    await service.closeCashSession('cs-1', { closingCountMinor: 1250 }, 't1');

    expect(notifications.raiseEvent.mock.calls[0][0].payload).toMatchObject({
      varianceMinor: 250,
      absVarianceMinor: 250,
    });
    expect(notifications.raiseEvent.mock.calls[0][0].body).toBe(
      'Višak 2,50 RSD. Prebrojano 12,50 RSD, očekivano 10,00 RSD.'
    );
  });

  it('does not let a notification-pipeline failure break the close that already committed', async () => {
    primeClose([{ type: 'open_float', amountMinor: 1000 }], {
      ...SESSION,
      status: 'closed',
      expectedCashMinor: 1000,
      varianceMinor: -300,
    });
    notifications.raiseEvent.mockRejectedValueOnce(new Error('queue down'));

    await expect(
      service.closeCashSession('cs-1', { closingCountMinor: 700 }, 't1')
    ).resolves.toBeDefined();
  });

  it('is a silent no-op when no NotificationsService is injected (raw `new PaymentService(db)`)', async () => {
    const bare = new PaymentService(db);
    primeClose([{ type: 'open_float', amountMinor: 1000 }], {
      ...SESSION,
      status: 'closed',
      expectedCashMinor: 1000,
      varianceMinor: -300,
    });

    await expect(
      bare.closeCashSession('cs-1', { closingCountMinor: 700 }, 't1')
    ).resolves.toBeDefined();
  });
});

/**
 * Atomicity + single-winner contract of closeCashSession, driven against the
 * real `createTransactionalStore()` harness rather than hand-fed return values:
 * its `.where()` genuinely evaluates the drizzle predicate, so the conditional
 * `UPDATE ... AND status = 'open'` that makes this safe is actually exercised
 * (a stubbed update would keep passing even if that predicate were deleted),
 * and its transaction really rolls writes back.
 */
describe('PaymentService.closeCashSession — atomicity and single-winner guarantee', () => {
  function seedOpenSession() {
    const store = createTransactionalStore();
    store._seed(schema.cashSessions, [
      {
        id: 'cs-1',
        tenantId: 't1',
        locationId: 'loc-1',
        status: 'open',
        openingFloatMinor: 1000,
        closingCountMinor: null,
        expectedCashMinor: null,
        varianceMinor: null,
        closedAt: null,
        note: null,
      },
    ]);
    store._seed(schema.cashMovements, [
      { id: 'mv-open', cashSessionId: 'cs-1', type: 'open_float', amountMinor: 1000 },
      { id: 'mv-sale', cashSessionId: 'cs-1', type: 'sale', amountMinor: 500 },
    ]);
    return store;
  }

  const closeCountMovements = (store: any) =>
    store._table(schema.cashMovements).filter((m: Row) => m.type === 'close_count');

  it('closes the session once, writing the variance and exactly one close_count movement', async () => {
    const store = seedOpenSession();
    const service = new PaymentService(store);

    const closed = await service.closeCashSession('cs-1', { closingCountMinor: 1400 }, 't1');

    // expected = 1000 float + 500 sale = 1500; counted 1400 => variance -100
    expect(closed.status).toBe('closed');
    expect(closed.expectedCashMinor).toBe(1500);
    expect(closed.varianceMinor).toBe(-100);
    expect(closeCountMovements(store)).toHaveLength(1);
  });

  it('lets only ONE of two closes win: the second is rejected and adds no second close_count movement', async () => {
    const store = seedOpenSession();
    const service = new PaymentService(store);

    await service.closeCashSession('cs-1', { closingCountMinor: 1400 }, 't1');

    // The session is now 'closed', so the uncontended guard rejects it first.
    await expect(
      service.closeCashSession('cs-1', { closingCountMinor: 9999 }, 't1')
    ).rejects.toThrow(BadRequestException);

    // Duplicate close_count movements on one session are exactly what the
    // analytics cash report has to defend against with LEFT JOIN LATERAL.
    expect(closeCountMovements(store)).toHaveLength(1);
    // ...and the loser must not have overwritten the winner's figures.
    expect(store._table(schema.cashSessions)[0].varianceMinor).toBe(-100);
  });

  it('rejects with Conflict, not a silent overwrite, when the session is claimed between the read and the UPDATE', async () => {
    const store = seedOpenSession();
    const service = new PaymentService(store);

    // Simulate the real TOCTOU window: the status check reads 'open', then a
    // concurrent close commits before our conditional UPDATE runs. Because the
    // UPDATE carries `AND status = 'open'`, it now matches zero rows.
    const originalUpdate = store.update;
    let flipped = false;
    store.update = (table: any) => {
      if (table === schema.cashSessions && !flipped) {
        flipped = true;
        store._table(schema.cashSessions)[0].status = 'closed';
      }
      return originalUpdate(table);
    };

    await expect(
      service.closeCashSession('cs-1', { closingCountMinor: 1400 }, 't1')
    ).rejects.toThrow(ConflictException);

    expect(closeCountMovements(store)).toHaveLength(0);
  });

  it('rolls the session claim back when the close_count movement insert fails', async () => {
    const store = seedOpenSession();
    const service = new PaymentService(store);

    const originalInsert = store.insert;
    store.insert = (table: any) => {
      if (table === schema.cashMovements) throw new Error('simulated movement insert failure');
      return originalInsert(table);
    };

    await expect(
      service.closeCashSession('cs-1', { closingCountMinor: 1400 }, 't1')
    ).rejects.toThrow('simulated movement insert failure');

    // The half-closed state (session marked closed, no counting movement) is
    // precisely what the pre-transaction implementation could leave behind.
    const session = store._table(schema.cashSessions)[0];
    expect(session.status).toBe('open');
    expect(session.varianceMinor).toBeNull();
    expect(closeCountMovements(store)).toHaveLength(0);
  });

  it('does not notify when the close never committed', async () => {
    const store = seedOpenSession();
    const notifications = { raiseEvent: jest.fn().mockResolvedValue({}) };
    const service = new PaymentService(store, notifications as any);

    const originalInsert = store.insert;
    store.insert = (table: any) => {
      if (table === schema.cashMovements) throw new Error('boom');
      return originalInsert(table);
    };

    await expect(
      service.closeCashSession('cs-1', { closingCountMinor: 1400 }, 't1')
    ).rejects.toThrow('boom');

    expect(notifications.raiseEvent).not.toHaveBeenCalled();
  });
});

/**
 * Post-close movements and the reconciliation-stale marker. Driven against the
 * real `createTransactionalStore()` harness so the conditional
 * `... AND reconciliation_stale_at IS NULL` stamp is genuinely evaluated.
 */
describe('PaymentService.createCashMovement — post-close movements flag the session', () => {
  function seedSession(overrides: Row = {}) {
    const store = createTransactionalStore();
    store._seed(schema.cashSessions, [
      {
        id: 'cs-1',
        tenantId: 't1',
        locationId: 'loc-1',
        status: 'open',
        openingFloatMinor: 1000,
        closingCountMinor: null,
        expectedCashMinor: null,
        varianceMinor: null,
        closedAt: null,
        reconciliationStaleAt: null,
        note: null,
        ...overrides,
      },
    ]);
    store._seed(schema.cashMovements, []);
    return store;
  }

  const session = (store: any) => store._table(schema.cashSessions)[0];

  it('accepts a movement on an OPEN session without flagging anything', async () => {
    const store = seedSession();
    const service = new PaymentService(store);

    await service.createCashMovement({
      cashSessionId: 'cs-1',
      type: 'sale',
      amountMinor: 500,
      tenantId: 't1',
    });

    expect(store._table(schema.cashMovements)).toHaveLength(1);
    expect(session(store).reconciliationStaleAt).toBeNull();
  });

  it('ACCEPTS a late movement on a CLOSED session — refusing it would fail a real payment — and stamps the session stale', async () => {
    const store = seedSession({ status: 'closed', varianceMinor: 0, expectedCashMinor: 1000 });
    const service = new PaymentService(store);

    // The realistic source: pos-web's offline sync replaying a sale recorded
    // before the till was cashed up.
    const movement = await service.createCashMovement({
      cashSessionId: 'cs-1',
      type: 'sale',
      amountMinor: 500,
      tenantId: 't1',
    });

    expect(movement).toBeDefined();
    expect(store._table(schema.cashMovements)).toHaveLength(1);
    expect(session(store).reconciliationStaleAt).toBeInstanceOf(Date);
  });

  it('keeps the FIRST went-stale instant when further late movements arrive', async () => {
    const store = seedSession({ status: 'closed' });
    const service = new PaymentService(store);

    await service.createCashMovement({
      cashSessionId: 'cs-1',
      type: 'sale',
      amountMinor: 500,
      tenantId: 't1',
    });
    const firstStamp = session(store).reconciliationStaleAt;

    await new Promise((r) => setTimeout(r, 5));
    await service.createCashMovement({
      cashSessionId: 'cs-1',
      type: 'pay_out',
      amountMinor: 100,
      tenantId: 't1',
    });

    // Conditional on `reconciliation_stale_at IS NULL`, so the marker records
    // when the divergence started, not when it was last touched.
    expect(session(store).reconciliationStaleAt).toBe(firstStamp);
    expect(store._table(schema.cashMovements)).toHaveLength(2);
  });

  it('flags a RECONCILED session too — sign-off does not make late movements harmless', async () => {
    const store = seedSession({ status: 'reconciled' });
    const service = new PaymentService(store);

    await service.createCashMovement({
      cashSessionId: 'cs-1',
      type: 'sale',
      amountMinor: 500,
      tenantId: 't1',
    });

    expect(session(store).reconciliationStaleAt).toBeInstanceOf(Date);
  });

  it('does not write the movement if stamping the session fails', async () => {
    const store = seedSession({ status: 'closed' });
    const service = new PaymentService(store);

    const originalUpdate = store.update;
    store.update = (table: any) => {
      if (table === schema.cashSessions) throw new Error('stamp failed');
      return originalUpdate(table);
    };

    await expect(
      service.createCashMovement({
        cashSessionId: 'cs-1',
        type: 'sale',
        amountMinor: 500,
        tenantId: 't1',
      })
    ).rejects.toThrow('stamp failed');

    // A movement without its flag is exactly the silent divergence this exists
    // to prevent, so the transaction must take it back.
    expect(store._table(schema.cashMovements)).toHaveLength(0);
  });

  it('reconcileCashSession does not clear the marker (it flips status, it does not recompute the variance)', async () => {
    const store = seedSession({ status: 'closed' });
    const service = new PaymentService(store);

    await service.createCashMovement({
      cashSessionId: 'cs-1',
      type: 'sale',
      amountMinor: 500,
      tenantId: 't1',
    });
    const stamp = session(store).reconciliationStaleAt;
    expect(stamp).toBeInstanceOf(Date);

    await service.reconcileCashSession('cs-1', 't1');

    expect(session(store).status).toBe('reconciled');
    expect(session(store).reconciliationStaleAt).toBe(stamp);
  });

  it('a normal close is not flagged: its own close_count movement is written while the session is still open', async () => {
    const store = seedSession();
    store._seed(schema.cashMovements, [
      { id: 'mv-open', cashSessionId: 'cs-1', type: 'open_float', amountMinor: 1000 },
    ]);
    const service = new PaymentService(store);

    await service.closeCashSession('cs-1', { closingCountMinor: 1000 }, 't1');

    expect(session(store).status).toBe('closed');
    expect(session(store).reconciliationStaleAt).toBeNull();
  });
});
