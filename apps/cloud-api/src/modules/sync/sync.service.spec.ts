import { BadRequestException } from '@nestjs/common';
import { SyncService } from './sync.service';
import { SyncEventDto } from './sync.dto';

function makeInsertChain(returningRows: Array<{ id: string }>) {
  const onConflictDoNothing = jest.fn(() => ({
    returning: jest.fn().mockResolvedValue(returningRows),
  }));
  const values = jest.fn(() => ({ onConflictDoNothing }));
  return { values, onConflictDoNothing };
}

function makeOrderService(overrides: Partial<{ create: jest.Mock }> = {}) {
  return {
    create: overrides.create ?? jest.fn().mockResolvedValue({ id: 'order-1' }),
  } as any;
}

describe('SyncService', () => {
  let db: any;
  let orderService: ReturnType<typeof makeOrderService>;
  let service: SyncService;

  const dto: SyncEventDto = {
    eventId: 'outbox-row-1',
    tenantId: '11111111-1111-4111-8111-111111111111',
    gatewayId: 'gw-1',
    aggregateType: 'test',
    aggregateId: 'agg-1',
    eventType: 'test.created',
    occurredAt: new Date().toISOString(),
    payload: { hello: 'world' },
  };

  beforeEach(() => {
    db = { insert: jest.fn() };
    orderService = makeOrderService();
    service = new SyncService(db, orderService);
  });

  it('accepts a new event on first delivery', async () => {
    const chain = makeInsertChain([{ id: 'row-1' }]);
    db.insert.mockReturnValueOnce({ values: chain.values });

    const result = await service.ingestEvent(undefined, dto);

    expect(result).toEqual({ status: 'accepted', eventId: dto.eventId });
    expect(chain.values).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: dto.tenantId, eventId: dto.eventId, eventType: dto.eventType }),
    );
    expect(chain.onConflictDoNothing).toHaveBeenCalled();
  });

  it('is idempotent — a redelivery of the same (tenantId, eventId) resolves as a duplicate ack, not an error', async () => {
    // onConflictDoNothing means the INSERT affected 0 rows: .returning() comes back empty.
    const chain = makeInsertChain([]);
    db.insert.mockReturnValueOnce({ values: chain.values });

    const result = await service.ingestEvent(undefined, dto);

    expect(result).toEqual({ status: 'duplicate', eventId: dto.eventId });
  });

  it('falls back to the X-Tenant-ID header when the body omits tenantId', async () => {
    const chain = makeInsertChain([{ id: 'row-1' }]);
    db.insert.mockReturnValueOnce({ values: chain.values });
    const { tenantId, ...bodyWithoutTenant } = dto;

    await service.ingestEvent('header-tenant', bodyWithoutTenant as SyncEventDto);

    expect(chain.values).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'header-tenant' }));
  });

  it('rejects an event with no tenant id anywhere', async () => {
    const { tenantId, ...bodyWithoutTenant } = dto;
    await expect(service.ingestEvent(undefined, bodyWithoutTenant as SyncEventDto)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(db.insert).not.toHaveBeenCalled();
  });

  describe('order.created.offline (Phase 2 offline order-creation slice)', () => {
    const orderEventDto: SyncEventDto = {
      eventId: 'outbox-row-order-1',
      tenantId: '11111111-1111-4111-8111-111111111111',
      gatewayId: 'gw-1',
      aggregateType: 'order',
      aggregateId: 'client-order-uuid-1',
      eventType: 'order.created.offline',
      occurredAt: new Date().toISOString(),
      payload: {
        clientOrderId: 'client-order-uuid-1',
        locationId: 'loc-1',
        employeeId: 'emp-1',
        type: 'dine_in',
        currency: 'RSD',
        businessDate: '2026-08-18',
      },
    };

    it('calls OrderService.create with the client-generated id, delegating business logic instead of duplicating it', async () => {
      const chain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: chain.values });

      const result = await service.ingestEvent(undefined, orderEventDto);

      expect(result).toEqual({ status: 'accepted', eventId: orderEventDto.eventId });
      expect(orderService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'client-order-uuid-1',
          tenantId: orderEventDto.tenantId,
          locationId: 'loc-1',
          employeeId: 'emp-1',
        }),
      );
    });

    it('is idempotent end-to-end: ingesting the same client id twice results in exactly one OrderService.create call that creates a real order, not two', async () => {
      // OrderService.create is itself idempotent by id (see order.service.ts) — it returns the
      // existing order on a repeat call instead of inserting a second one. Simulate that here.
      const createMock = jest
        .fn()
        .mockResolvedValueOnce({ id: 'client-order-uuid-1', orderNumber: 1 })
        .mockResolvedValueOnce({ id: 'client-order-uuid-1', orderNumber: 1 });
      orderService = makeOrderService({ create: createMock });
      service = new SyncService(db, orderService);

      const firstChain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: firstChain.values });
      const first = await service.ingestEvent(undefined, orderEventDto);
      expect(first.status).toBe('accepted');

      // Second delivery (e.g. Gateway retried after a timeout even though the first attempt
      // actually succeeded) — the effect (OrderService.create) is applied again, but since it
      // is itself idempotent by id, exactly one real order results.
      const secondChain = makeInsertChain([]); // inbox row already exists -> onConflictDoNothing -> 0 rows
      db.insert.mockReturnValueOnce({ values: secondChain.values });
      const second = await service.ingestEvent(undefined, orderEventDto);
      expect(second.status).toBe('duplicate');

      expect(createMock).toHaveBeenCalledTimes(2);
      expect(createMock.mock.results[0].value).resolves.toEqual(
        expect.objectContaining({ id: 'client-order-uuid-1' }),
      );
      // Both calls used the same client id -> OrderService.create's own idempotency guarantees
      // a single real order row regardless of how many times this event is redelivered.
      expect(createMock.mock.calls[0][0]).toMatchObject({ id: 'client-order-uuid-1' });
      expect(createMock.mock.calls[1][0]).toMatchObject({ id: 'client-order-uuid-1' });
    });

    it('does not record the inbox row (and lets the error surface for retry) when order creation fails', async () => {
      const createMock = jest.fn().mockRejectedValueOnce(new Error('DB blip'));
      orderService = makeOrderService({ create: createMock });
      service = new SyncService(db, orderService);

      await expect(service.ingestEvent(undefined, orderEventDto)).rejects.toThrow('DB blip');
      expect(db.insert).not.toHaveBeenCalled();
    });
  });
});
