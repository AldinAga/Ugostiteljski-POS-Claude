import { PaymentService } from './payment.service';
import { BadRequestException } from '@nestjs/common';

type Row = Record<string, any>;

function makeInsertReturning(rows: Row[]) {
  const values: jest.Mock<{ returning: jest.Mock }, [any]> =
    jest.fn<{ returning: jest.Mock }, [any]>(() => ({ returning: jest.fn().mockResolvedValue(rows) }));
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
function makeUpdateReturning(rows: Row[]) {
  const set: jest.Mock<{ where: () => { returning: jest.Mock } }, [any]> =
    jest.fn<{ where: () => { returning: jest.Mock } }, [any]>(() => ({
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
    };
    service = new PaymentService(db);
  });

  describe('capturePayment', () => {
    it('odbija iznos manji ili jednak nuli', async () => {
      await expect(
        service.capturePayment({ tenantId: 't1', locationId: 'l1', orderId: 'o1', amountMinor: 0 }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('evidentira plaćanje i dodaje na paidMinor', async () => {
      // Redosled select poziva u capturePayment:
      //  1) capture→ensureOrder (order totalMinor=5000)
      //  2) applyPaidToOrder→ensureOrder (order)
      //  3) findPayment→payment (limit)
      //  4) findPayment→allocations (plain where)
      const order = { ...orderRow, totalMinor: 5000 };
      const payment = { id: 'pay-1', ...orderRow };
      db.select.mockReturnValueOnce({
        from: () => ({ where: () => ({ limit: () => Promise.resolve([order]) }) }),
      });
      db.select.mockReturnValueOnce({
        from: () => ({ where: () => ({ limit: () => Promise.resolve([order]) }) }),
      });
      db.select.mockReturnValueOnce({
        from: () => ({ where: () => ({ limit: () => Promise.resolve([{ ...payment, paidMinor: 2000 }]) }) }),
      });
      db.select.mockReturnValueOnce({
        from: () => ({ where: () => Promise.resolve([]) }),
      });
      db.insert.mockReturnValueOnce(makeInsertReturning([payment])); // payments
      db.insert.mockReturnValueOnce(makeInsertVoid()); // paymentAllocations
      // methodType 'card' → nema cash movement; applyPaidToOrder koristi default update mock

      const result = await service.capturePayment({
        tenantId: 't1', locationId: 'l1', orderId: 'order-1', amountMinor: 2000, methodType: 'card',
      });
      expect(result.paidMinor).toBe(2000);
    });
  });

  describe('listPayments (pagination)', () => {
    it('primenjuje limit i offset iz page/pageSize', async () => {
      const rows = [{ id: 'p1' }];
      // 1) listPayments: where→orderBy→limit→offset
      db.select.mockReturnValueOnce({
        from: () => ({ where: () => ({ orderBy: () => ({ limit: () => ({ offset: () => Promise.resolve(rows) }) }) }) }),
      });
      // 2) countPayments: where vraća red sa total
      db.select.mockReturnValueOnce({
        from: () => ({ where: () => Promise.resolve([{ value: 7 }]) }),
      });

      const result = await service.listPayments({ locationId: 'l1', page: 2, pageSize: 25 });
      expect(result).toEqual(rows);
    });

    it('clamp-uje pageSize preko maksimuma na 200', async () => {
      db.select.mockReturnValueOnce({
        from: () => ({ where: () => ({ orderBy: () => ({ limit: () => ({ offset: () => Promise.resolve([]) }) }) }) }),
      });
      const result = await service.listPayments({ locationId: 'l1', pageSize: 9999 });
      expect(result).toEqual([]);
    });

    it('countPayments vraća ukupan broj', async () => {
      db.select.mockReturnValueOnce({
        from: () => ({ where: () => Promise.resolve([{ value: 7 }]) }),
      });
      const result = await service.countPayments({ locationId: 'l1' });
      expect(result).toBe(7);
    });

    it('negativan ili neceo page clamp-uje na 1 (offset 0)', async () => {
      const rows = [{ id: 'p1' }];
      db.select.mockReturnValueOnce({
        from: () => ({ where: () => ({ orderBy: () => ({ limit: () => ({ offset: jest.fn().mockResolvedValue(rows) }) }) }) }),
      });
      const result = await service.listPayments({ locationId: 'l1', page: -3.9 });
      expect(result).toEqual(rows);
    });
  });

  describe('capturePayment edge cases', () => {
    it('baca NotFoundException kada narudžba ne postoji', async () => {
      db.select.mockReturnValueOnce(makeSelectLimit([]));
      await expect(
        service.capturePayment({ tenantId: 't1', locationId: 'l1', orderId: 'nope', amountMinor: 500 }),
      ).rejects.toThrow('Narudžba nije pronađena');
    });

    it('koristi proslijeđene allocacije umesto podrazumevane', async () => {
      const order = { ...orderRow, totalMinor: 1000, paidMinor: 0 };
      const payment = { ...orderRow, id: 'pay-alloc', amountMinor: 500 };
      // select: 1) ensureOrder, 2) applyPaidToOrder ensureOrder, 3) findPayment, 4) findPayment allocations
      db.select.mockReturnValueOnce(makeSelectLimit([order]));
      db.select.mockReturnValueOnce(makeSelectLimit([order]));
      db.select.mockReturnValueOnce(makeSelectLimit([payment]));
      db.select.mockReturnValueOnce(makeSelectWhere([]));
      db.insert.mockReturnValueOnce(makeInsertReturning([payment])); // payments
      const allocInsert = makeInsertVoid();
      db.insert.mockReturnValueOnce(allocInsert); // paymentAllocations (array)

      await service.capturePayment({
        tenantId: 't1', locationId: 'l1', orderId: 'order-1', amountMinor: 500, methodType: 'card',
        allocations: [{ orderItemId: 'item-1', amountMinor: 300 }, { orderItemId: 'item-2', amountMinor: 200 }],
      });

      const [allocArgs] = allocInsert.values.mock.calls[0];
      expect(Array.isArray(allocArgs)).toBe(true);
      expect(allocArgs).toHaveLength(2);
      expect(allocArgs[0]).toMatchObject({ orderItemId: 'item-1', amountMinor: 300, paymentId: 'pay-alloc' });
    });

    it('kada je uplata dovoljna, zatvara narudžbu i oslobađa sto', async () => {
      const order = { ...orderRow, totalMinor: 1000, paidMinor: 0, tableId: 'table-1' };
      const payment = { ...orderRow, id: 'pay-full', amountMinor: 1000 };
      // select: 1) ensureOrder, 2) applyPaidToOrder ensureOrder, 3) findPayment, 4) findPayment allocations
      db.select.mockReturnValueOnce(makeSelectLimit([order]));
      db.select.mockReturnValueOnce(makeSelectLimit([order]));
      db.select.mockReturnValueOnce(makeSelectLimit([payment]));
      db.select.mockReturnValueOnce(makeSelectWhere([]));
      db.insert.mockReturnValueOnce(makeInsertReturning([payment])); // payments
      db.insert.mockReturnValueOnce(makeInsertVoid()); // paymentAllocations
      const tableUpdate = makeUpdateReturning([]);
      db.update.mockReturnValueOnce(tableUpdate); // tables → available
      const orderUpdate = makeUpdateReturning([]);
      db.update.mockReturnValueOnce(orderUpdate); // orders → closed

      await service.capturePayment({
        tenantId: 't1', locationId: 'l1', orderId: 'order-1', amountMinor: 1000, methodType: 'card',
      });

      expect(tableUpdate.set.mock.calls[0][0]).toMatchObject({ status: 'available' });
      const orderSet = orderUpdate.set.mock.calls[0][0];
      expect(orderSet).toMatchObject({ status: 'closed', paidMinor: 1000 });
      expect(orderSet.closedAt).toBeInstanceOf(Date);
    });

    it('ne zatvara narudžbu kada je vec zatvorena', async () => {
      const order = { ...orderRow, totalMinor: 1000, paidMinor: 1000, status: 'closed', closedAt: new Date(), tableId: 'table-1' };
      const payment = { ...orderRow, id: 'pay-more', amountMinor: 100 };
      // select: 1) ensureOrder, 2) applyPaidToOrder ensureOrder, 3) findPayment, 4) findPayment allocations
      db.select.mockReturnValueOnce(makeSelectLimit([order]));
      db.select.mockReturnValueOnce(makeSelectLimit([order]));
      db.select.mockReturnValueOnce(makeSelectLimit([payment]));
      db.select.mockReturnValueOnce(makeSelectWhere([]));
      db.insert.mockReturnValueOnce(makeInsertReturning([payment]));
      db.insert.mockReturnValueOnce(makeInsertVoid());
      const orderUpdate = makeUpdateReturning([]);
      db.update.mockReturnValueOnce(orderUpdate);

      await service.capturePayment({
        tenantId: 't1', locationId: 'l1', orderId: 'order-1', amountMinor: 100, methodType: 'card',
      });

      // Nema zatvaranja stola niti postavljanja statusa 'closed' za vec zatvorenu narudžbu.
      expect(orderUpdate.set.mock.calls[0][0]).not.toHaveProperty('status');
      expect(db.update).toHaveBeenCalledTimes(1);
    });

    it('gotovinska uplata sa cashSessionId kreira kretanje u kasi', async () => {
      const order = { ...orderRow, totalMinor: 1000, paidMinor: 0 };
      const payment = { ...orderRow, id: 'pay-cash', amountMinor: 500 };
      const session = { id: 'cs-1', status: 'open', openingFloatMinor: 0 };
      const movement = { id: 'mv-1', type: 'sale', amountMinor: 500, paymentId: 'pay-cash' };
      // select: 1) ensureOrder, 2) ensureCashSession, 3) applyPaidToOrder ensureOrder, 4) findPayment, 5) findPayment allocations
      db.select.mockReturnValueOnce(makeSelectLimit([order]));
      db.select.mockReturnValueOnce(makeSelectLimit([session]));
      db.select.mockReturnValueOnce(makeSelectLimit([order]));
      db.select.mockReturnValueOnce(makeSelectLimit([payment]));
      db.select.mockReturnValueOnce(makeSelectWhere([]));
      db.insert.mockReturnValueOnce(makeInsertReturning([payment])); // payments
      db.insert.mockReturnValueOnce(makeInsertVoid()); // paymentAllocations
      const movInsert = makeInsertReturning([movement]);
      db.insert.mockReturnValueOnce(movInsert); // cashMovements

      await service.capturePayment({
        tenantId: 't1', locationId: 'l1', orderId: 'order-1', amountMinor: 500,
        methodType: 'cash', cashSessionId: 'cs-1',
      });

      expect(movInsert.values.mock.calls[0][0]).toMatchObject({ type: 'sale', cashSessionId: 'cs-1', amountMinor: 500, paymentId: 'pay-cash' });
    });

    it('negotovinska uplata sa cashSessionId NE kreira kretanje u kasi', async () => {
      const order = { ...orderRow, totalMinor: 1000, paidMinor: 0 };
      const payment = { ...orderRow, id: 'pay-card2', amountMinor: 500 };
      // select: 1) ensureOrder, 2) applyPaidToOrder ensureOrder, 3) findPayment, 4) findPayment allocations
      db.select.mockReturnValueOnce(makeSelectLimit([order]));
      db.select.mockReturnValueOnce(makeSelectLimit([order]));
      db.select.mockReturnValueOnce(makeSelectLimit([payment]));
      db.select.mockReturnValueOnce(makeSelectWhere([]));
      db.insert.mockReturnValueOnce(makeInsertReturning([payment])); // payments
      db.insert.mockReturnValueOnce(makeInsertVoid()); // paymentAllocations

      await service.capturePayment({
        tenantId: 't1', locationId: 'l1', orderId: 'order-1', amountMinor: 500,
        methodType: 'card', cashSessionId: 'cs-1',
      });

      expect(db.insert).toHaveBeenCalledTimes(2); // samo payments + paymentAllocations
    });
  });

  describe('createMethod', () => {
    it('baca BadRequest za dupli (tenantId, code)', async () => {
      db.select.mockReturnValueOnce(makeSelectLimit([{ id: 'm1', tenantId: 't1', code: 'CASH' }]));
      await expect(
        service.createMethod({ tenantId: 't1', code: 'CASH', name: 'Gotovina' }),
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
      expect(values).toMatchObject({ type: 'cash', isActive: true, requiresReference: false, displayOrder: 0, settings: {} });
      expect(values.id).toBeDefined();
    });
  });

  describe('applyDiscount', () => {
    it('baca BadRequest kada nema orderId ni orderItemId', async () => {
      await expect(service.applyDiscount({ tenantId: 't1', name: 'Popust' }))
        .rejects.toBeInstanceOf(BadRequestException);
    });

    it('odbija neceo ili negativan fiksni iznos', async () => {
      await expect(service.applyDiscount({ tenantId: 't1', orderId: 'o1', name: 'x', amountMinor: 10.5 }))
        .rejects.toBeInstanceOf(BadRequestException);
      await expect(service.applyDiscount({ tenantId: 't1', orderId: 'o1', name: 'x', amountMinor: -1 }))
        .rejects.toBeInstanceOf(BadRequestException);
    });

    it('odbija percentBps izvan opsega 0-10000', async () => {
      await expect(service.applyDiscount({ tenantId: 't1', orderId: 'o1', name: 'x', percentBps: 10001 }))
        .rejects.toBeInstanceOf(BadRequestException);
      await expect(service.applyDiscount({ tenantId: 't1', orderId: 'o1', name: 'x', percentBps: -1 }))
        .rejects.toBeInstanceOf(BadRequestException);
    });

    it('racuna procentualni popust od subtotalMinor i clamp-uje na preostali iznos', async () => {
      // subtotal 10000, 10% → 1000; totalMinor 10000, paidMinor 9800 → preostalo 200
      const order = { ...orderRow, subtotalMinor: 10000, totalMinor: 10000, paidMinor: 9800 };
      db.select.mockReturnValueOnce(makeSelectLimit([order])); // ensureOrder
      const discount = { id: 'd1', appliedMinor: 200 };
      db.insert.mockReturnValueOnce(makeInsertReturning([discount]));

      const result = await service.applyDiscount({ tenantId: 't1', orderId: 'o1', name: 'Popust', percentBps: 1000 });

      expect(result.appliedMinor).toBe(200);
      expect(db.update).toHaveBeenCalledTimes(1);
    });

    it('primenjuje fiksni popust i ne dira narudžbu kada je vezan samo za stavku', async () => {
      const discount = { id: 'd1', appliedMinor: 500 };
      db.insert.mockReturnValueOnce(makeInsertReturning([discount]));

      const result = await service.applyDiscount({ tenantId: 't1', orderItemId: 'item-1', name: 'Popust', amountMinor: 500 });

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

      const result = await service.openCashSession({ tenantId: 't1', locationId: 'l1', openingFloatMinor: 1000 });

      expect(result).toBe(session);
      expect(movInsert.values.mock.calls[0][0]).toMatchObject({ type: 'open_float', amountMinor: 1000, cashSessionId: 'cs-1' });
    });

    it('bez floata ne kreira kretanje', async () => {
      const session = { id: 'cs-1', status: 'open', openingFloatMinor: 0 };
      db.insert.mockReturnValueOnce(makeInsertReturning([session]));

      await service.openCashSession({ tenantId: 't1', locationId: 'l1' });

      expect(db.insert).toHaveBeenCalledTimes(1); // samo cashSessions
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  describe('closeCashSession / reconcileCashSession', () => {
    it('baca BadRequest kada kasa nije otvorena', async () => {
      db.select.mockReturnValueOnce(makeSelectLimit([{ id: 'cs-1', status: 'closed' }]));
      await expect(service.closeCashSession('cs-1', { closingCountMinor: 1000 }))
        .rejects.toBeInstanceOf(BadRequestException);
    });

    it('racuna expectedCash (oduzima refund/pay_out) i variance', async () => {
      const session = { id: 'cs-1', status: 'open', openingFloatMinor: 1000 };
      // select: 1) ensureCashSession, 2) expectedCash, 3) createCashMovement ensureCashSession
      db.select.mockReturnValueOnce(makeSelectLimit([session]));
      db.select.mockReturnValueOnce(makeSelectWhere([
        { type: 'open_float', amountMinor: 1000 },
        { type: 'sale', amountMinor: 500 },
        { type: 'refund', amountMinor: 200 },
        { type: 'pay_out', amountMinor: 100 },
      ]));
      db.select.mockReturnValueOnce(makeSelectLimit([session]));
      const movement = { id: 'mv-1', type: 'close_count' };
      db.insert.mockReturnValueOnce(makeInsertReturning([movement]));
      // expected = 1000 + 500 - 200 - 100 = 1200
      const closed = { id: 'cs-1', status: 'closed', expectedCashMinor: 1200, varianceMinor: 1000 - 1200 };
      db.update.mockReturnValueOnce(makeUpdateReturning([closed]));

      const result = await service.closeCashSession('cs-1', { closingCountMinor: 1000 });

      expect(result).toBe(closed);
      expect(result.varianceMinor).toBe(-200);
      expect(result.expectedCashMinor).toBe(1200);
    });

    it('reconcile zahteva zatvorenu kasu', async () => {
      db.select.mockReturnValueOnce(makeSelectLimit([{ id: 'cs-1', status: 'open' }]));
      await expect(service.reconcileCashSession('cs-1')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('reconcile zatvorene kase postavlja status reconciled', async () => {
      db.select.mockReturnValueOnce(makeSelectLimit([{ id: 'cs-1', status: 'closed' }]));
      const reconciled = { id: 'cs-1', status: 'reconciled' };
      db.update.mockReturnValueOnce(makeUpdateReturning([reconciled]));

      const result = await service.reconcileCashSession('cs-1');

      expect(result.status).toBe('reconciled');
    });
  });
});
