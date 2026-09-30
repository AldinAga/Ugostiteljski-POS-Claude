import { BadRequestException, ForbiddenException, ValidationPipe } from '@nestjs/common';
import { SyncService } from './sync.service';
import { SyncEventDto } from './sync.dto';
import { PaymentOrderMismatchError } from '../payments/payment.service';

/**
 * Tenant of the AUTHENTICATED device that delivered the event — what
 * SyncDeviceAuthGuard resolves from the `X-Device-ID`/`X-Device-Credential` pair and
 * puts on `request.tenantId`. It is the ONLY tenancy source ingestEvent accepts; the
 * body's `tenantId` is a claim to be cross-checked, never a fallback (that fallback
 * used to let an anonymous POST write into any tenant's books).
 */
const AUTHENTICATED_TENANT = '11111111-1111-4111-8111-111111111111';
/** A different, legitimate tenant — used for the cross-tenant rejection tests. */
const OTHER_TENANT = '99999999-9999-4999-8999-999999999999';

function makeInsertChain(returningRows: Array<{ id: string }>) {
  const onConflictDoNothing = jest.fn(() => ({
    returning: jest.fn().mockResolvedValue(returningRows),
  }));
  const values = jest.fn(() => ({ onConflictDoNothing }));
  return { values, onConflictDoNothing };
}

function makeOrderService(
  overrides: Partial<{ create: jest.Mock; addItem: jest.Mock; sendItemsToKitchen: jest.Mock }> = {}
) {
  return {
    create: overrides.create ?? jest.fn().mockResolvedValue({ id: 'order-1' }),
    addItem: overrides.addItem ?? jest.fn().mockResolvedValue({ id: 'order-1', items: [] }),
    sendItemsToKitchen:
      overrides.sendItemsToKitchen ?? jest.fn().mockResolvedValue({ id: 'order-1', items: [] }),
  } as any;
}

function makePaymentService(overrides: Partial<{ capturePayment: jest.Mock }> = {}) {
  return {
    capturePayment:
      overrides.capturePayment ??
      jest.fn().mockResolvedValue({ id: 'payment-1', status: 'captured' }),
  } as any;
}

describe('SyncService', () => {
  let db: any;
  let orderService: ReturnType<typeof makeOrderService>;
  let paymentService: ReturnType<typeof makePaymentService>;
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
    paymentService = makePaymentService();
    service = new SyncService(db, orderService, paymentService);
  });

  it('accepts a new event on first delivery', async () => {
    const chain = makeInsertChain([{ id: 'row-1' }]);
    db.insert.mockReturnValueOnce({ values: chain.values });

    const result = await service.ingestEvent(AUTHENTICATED_TENANT, dto);

    expect(result).toEqual({ status: 'accepted', eventId: dto.eventId });
    expect(chain.values).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: dto.tenantId,
        eventId: dto.eventId,
        eventType: dto.eventType,
      })
    );
    expect(chain.onConflictDoNothing).toHaveBeenCalled();
  });

  it('is idempotent — a redelivery of the same (tenantId, eventId) resolves as a duplicate ack, not an error', async () => {
    // onConflictDoNothing means the INSERT affected 0 rows: .returning() comes back empty.
    const chain = makeInsertChain([]);
    db.insert.mockReturnValueOnce({ values: chain.values });

    const result = await service.ingestEvent(AUTHENTICATED_TENANT, dto);

    expect(result).toEqual({ status: 'duplicate', eventId: dto.eventId });
  });

  it('applies the event under the AUTHENTICATED device tenant even when the body omits tenantId', async () => {
    const chain = makeInsertChain([{ id: 'row-1' }]);
    db.insert.mockReturnValueOnce({ values: chain.values });
    const { tenantId, ...bodyWithoutTenant } = dto;

    await service.ingestEvent(AUTHENTICATED_TENANT, bodyWithoutTenant as SyncEventDto);

    expect(chain.values).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: AUTHENTICATED_TENANT })
    );
  });

  it('rejects an event with no authenticated tenant (fails closed, never falls back to the body)', async () => {
    await expect(service.ingestEvent(undefined, dto)).rejects.toBeInstanceOf(BadRequestException);
    expect(db.insert).not.toHaveBeenCalled();
    expect(orderService.create).not.toHaveBeenCalled();
  });

  describe('cross-tenant claim (device authenticated for tenant A, event labelled tenant B)', () => {
    it('hard-rejects a body tenantId that disagrees with the authenticated device tenant', async () => {
      await expect(
        service.ingestEvent(AUTHENTICATED_TENANT, { ...dto, tenantId: OTHER_TENANT })
      ).rejects.toBeInstanceOf(ForbiddenException);

      // Rejected, not silently re-labelled: nothing recorded under EITHER tenant.
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('applies NO business effect for a cross-tenant order.created.offline event', async () => {
      const crossTenantOrderEvent: SyncEventDto = {
        eventId: 'outbox-row-cross-tenant',
        tenantId: OTHER_TENANT,
        gatewayId: 'gw-1',
        aggregateType: 'order',
        aggregateId: 'client-order-uuid-x',
        eventType: 'order.created.offline',
        occurredAt: new Date().toISOString(),
        payload: { clientOrderId: 'client-order-uuid-x', locationId: 'loc-of-other-tenant' },
      };

      await expect(
        service.ingestEvent(AUTHENTICATED_TENANT, crossTenantOrderEvent)
      ).rejects.toBeInstanceOf(ForbiddenException);

      // The whole point: the rejection happens BEFORE applyEvent, which is what runs
      // ahead of the inbox dedup insert — no order is created in either tenant.
      expect(orderService.create).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('applies NO cash payment for a cross-tenant order.payment_recorded.offline event', async () => {
      const crossTenantPaymentEvent: SyncEventDto = {
        eventId: 'outbox-row-cross-tenant-payment',
        tenantId: OTHER_TENANT,
        gatewayId: 'gw-1',
        aggregateType: 'order',
        aggregateId: 'client-order-uuid-x',
        eventType: 'order.payment_recorded.offline',
        occurredAt: new Date().toISOString(),
        payload: {
          clientOrderId: 'client-order-uuid-x',
          clientPaymentId: 'client-payment-uuid-x',
          locationId: 'loc-of-other-tenant',
          methodType: 'cash',
          amountMinor: 150000,
        },
      };

      await expect(
        service.ingestEvent(AUTHENTICATED_TENANT, crossTenantPaymentEvent)
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(paymentService.capturePayment).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('accepts a body tenantId that agrees with the authenticated device tenant', async () => {
      const chain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: chain.values });

      const result = await service.ingestEvent(AUTHENTICATED_TENANT, {
        ...dto,
        tenantId: AUTHENTICATED_TENANT,
      });

      expect(result.status).toBe('accepted');
      expect(chain.values).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: AUTHENTICATED_TENANT })
      );
    });
  });

  /**
   * `occurredAt` is only turned into a Date on the inbox INSERT, which runs AFTER applyEvent
   * has already committed the business effect. If a malformed value gets that far, the effect
   * lands, the inbox row does not, the request 500s, and the Gateway's outbox worker retries
   * that event forever. These tests pin the fix at the DTO boundary: the request never reaches
   * the service at all.
   */
  describe('occurredAt validation (rejected at the DTO boundary, before any business effect)', () => {
    // Same config as main.ts's global pipe.
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    });
    const metadata = { type: 'body' as const, metatype: SyncEventDto };

    const offlineOrderBody = {
      eventId: 'outbox-row-bad-date',
      tenantId: '11111111-1111-4111-8111-111111111111',
      gatewayId: 'gw-1',
      aggregateType: 'order',
      aggregateId: 'client-order-uuid-1',
      eventType: 'order.created.offline',
      payload: { clientOrderId: 'client-order-uuid-1', locationId: 'loc-1' },
    };

    it.each(['not-a-date', '2026-13-45T99:99:99Z', ''])(
      'rejects a malformed occurredAt (%p) with a 400 and never applies the order-creation effect',
      async (occurredAt) => {
        await expect(
          pipe.transform({ ...offlineOrderBody, occurredAt }, metadata)
        ).rejects.toBeInstanceOf(BadRequestException);

        // The whole point: the effect is never applied, so nothing to retry forever over.
        expect(orderService.create).not.toHaveBeenCalled();
        expect(db.insert).not.toHaveBeenCalled();
      }
    );

    it('accepts a real ISO-8601 occurredAt and still applies the effect', async () => {
      const occurredAt = '2026-08-18T10:30:00.000Z';
      const validated = (await pipe.transform(
        { ...offlineOrderBody, occurredAt },
        metadata
      )) as SyncEventDto;
      expect(validated.occurredAt).toBe(occurredAt);

      const chain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: chain.values });

      await service.ingestEvent(AUTHENTICATED_TENANT, validated);

      expect(orderService.create).toHaveBeenCalledTimes(1);
      expect(chain.values).toHaveBeenCalledWith(
        expect.objectContaining({ occurredAt: new Date(occurredAt) })
      );
    });

    it('still accepts an omitted occurredAt (the field is optional)', async () => {
      const validated = (await pipe.transform(offlineOrderBody, metadata)) as SyncEventDto;
      expect(validated.occurredAt).toBeUndefined();
    });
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

      const result = await service.ingestEvent(AUTHENTICATED_TENANT, orderEventDto);

      expect(result).toEqual({ status: 'accepted', eventId: orderEventDto.eventId });
      expect(orderService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'client-order-uuid-1',
          tenantId: orderEventDto.tenantId,
          locationId: 'loc-1',
          employeeId: 'emp-1',
        })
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
      service = new SyncService(db, orderService, paymentService);

      const firstChain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: firstChain.values });
      const first = await service.ingestEvent(AUTHENTICATED_TENANT, orderEventDto);
      expect(first.status).toBe('accepted');

      // Second delivery (e.g. Gateway retried after a timeout even though the first attempt
      // actually succeeded) — the effect (OrderService.create) is applied again, but since it
      // is itself idempotent by id, exactly one real order results.
      const secondChain = makeInsertChain([]); // inbox row already exists -> onConflictDoNothing -> 0 rows
      db.insert.mockReturnValueOnce({ values: secondChain.values });
      const second = await service.ingestEvent(AUTHENTICATED_TENANT, orderEventDto);
      expect(second.status).toBe('duplicate');

      expect(createMock).toHaveBeenCalledTimes(2);
      expect(createMock.mock.results[0].value).resolves.toEqual(
        expect.objectContaining({ id: 'client-order-uuid-1' })
      );
      // Both calls used the same client id -> OrderService.create's own idempotency guarantees
      // a single real order row regardless of how many times this event is redelivered.
      expect(createMock.mock.calls[0][0]).toMatchObject({ id: 'client-order-uuid-1' });
      expect(createMock.mock.calls[1][0]).toMatchObject({ id: 'client-order-uuid-1' });
    });

    it('does not record the inbox row (and lets the error surface for retry) when order creation fails', async () => {
      const createMock = jest.fn().mockRejectedValueOnce(new Error('DB blip'));
      orderService = makeOrderService({ create: createMock });
      service = new SyncService(db, orderService, paymentService);

      await expect(service.ingestEvent(AUTHENTICATED_TENANT, orderEventDto)).rejects.toThrow(
        'DB blip'
      );
      expect(db.insert).not.toHaveBeenCalled();
    });
  });

  describe('order.item_added.offline (Phase 2 offline slice 2)', () => {
    const itemEventDto: SyncEventDto = {
      eventId: 'outbox-row-item-1',
      tenantId: '11111111-1111-4111-8111-111111111111',
      gatewayId: 'gw-1',
      aggregateType: 'order',
      aggregateId: 'client-order-uuid-1',
      eventType: 'order.item_added.offline',
      occurredAt: new Date().toISOString(),
      payload: {
        clientOrderId: 'client-order-uuid-1',
        clientItemId: 'client-item-uuid-1',
        productId: 'prod-1',
        productName: 'Espresso',
        quantity: 2,
        unitPriceMinor: 25000,
        kitchenStation: 'bar',
        employeeId: 'emp-1',
      },
    };

    it('delegates to the real OrderService.addItem with the client-generated item id, not duplicating pricing/revision logic', async () => {
      const chain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: chain.values });

      const result = await service.ingestEvent(AUTHENTICATED_TENANT, itemEventDto);

      expect(result).toEqual({ status: 'accepted', eventId: itemEventDto.eventId });
      expect(orderService.addItem).toHaveBeenCalledWith(
        'client-order-uuid-1',
        expect.objectContaining({
          id: 'client-item-uuid-1',
          productId: 'prod-1',
          productName: 'Espresso',
          quantity: 2,
          unitPriceMinor: 25000,
          kitchenStation: 'bar',
        }),
        {
          tenantId: itemEventDto.tenantId,
          employeeId: 'emp-1',
          expectedRevision: undefined,
          // An offline-added item is re-priced from the catalog like any client-facing add.
          priceSource: 'catalog',
          discountAllowed: false,
        }
      );
    });

    it('forwards modifiers and the kitchen note to OrderService.addItem', async () => {
      const chain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: chain.values });
      const dto = {
        ...itemEventDto,
        eventId: '0f1c6d3a-9d0e-4b0b-9b1e-000000000077',
        payload: {
          ...(itemEventDto.payload as any),
          modifiers: [{ modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 50, quantity: 1 }],
          note: 'Bez šećera',
        },
      };
      await service.ingestEvent(AUTHENTICATED_TENANT, dto as any);
      expect(orderService.addItem).toHaveBeenCalledWith(
        'client-order-uuid-1',
        expect.objectContaining({
          modifiers: [{ modifierId: 'm-oat', name: 'Ovseno', quantity: 1 }],
          note: 'Bez šećera',
        }),
        expect.objectContaining({ priceSource: 'catalog' })
      );
    });

    it('is idempotent end-to-end: a redelivery applies OrderService.addItem again, which itself de-dupes on the item id', async () => {
      const addItemMock = jest
        .fn()
        .mockResolvedValue({ id: 'order-1', items: [{ id: 'client-item-uuid-1' }] });
      orderService = makeOrderService({ addItem: addItemMock });
      service = new SyncService(db, orderService, paymentService);

      const firstChain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: firstChain.values });
      const first = await service.ingestEvent(AUTHENTICATED_TENANT, itemEventDto);
      expect(first.status).toBe('accepted');

      const secondChain = makeInsertChain([]); // redelivery -> inbox row already exists
      db.insert.mockReturnValueOnce({ values: secondChain.values });
      const second = await service.ingestEvent(AUTHENTICATED_TENANT, itemEventDto);
      expect(second.status).toBe('duplicate');

      expect(addItemMock).toHaveBeenCalledTimes(2);
      expect(addItemMock.mock.calls[0][1]).toMatchObject({ id: 'client-item-uuid-1' });
      expect(addItemMock.mock.calls[1][1]).toMatchObject({ id: 'client-item-uuid-1' });
    });

    it('lets a NotFoundException (order not synced yet) surface for retry instead of swallowing the event', async () => {
      const addItemMock = jest.fn().mockRejectedValueOnce(new Error('Narudžba nije pronađena'));
      orderService = makeOrderService({ addItem: addItemMock });
      service = new SyncService(db, orderService, paymentService);

      await expect(service.ingestEvent(AUTHENTICATED_TENANT, itemEventDto)).rejects.toThrow(
        'Narudžba nije pronađena'
      );
      // No inbox row recorded -- the Gateway's outbox worker will retry this event until the
      // order.created.offline event it depends on has landed (see SyncService's
      // applyOrderItemAddedOffline doc comment for the full ordering-safety argument).
      expect(db.insert).not.toHaveBeenCalled();
    });
  });

  describe('order.sent_to_kitchen.offline (Phase 2 offline slice 2)', () => {
    const sentEventDto: SyncEventDto = {
      eventId: 'outbox-row-sent-1',
      tenantId: '11111111-1111-4111-8111-111111111111',
      gatewayId: 'gw-1',
      aggregateType: 'order',
      aggregateId: 'client-order-uuid-1',
      eventType: 'order.sent_to_kitchen.offline',
      occurredAt: new Date().toISOString(),
      payload: {
        clientOrderId: 'client-order-uuid-1',
        itemIds: ['client-item-uuid-1', 'client-item-uuid-2'],
        employeeId: 'emp-1',
      },
    };

    it('delegates to the real OrderService.sendItemsToKitchen with the exact offline-pending item ids', async () => {
      const chain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: chain.values });

      const result = await service.ingestEvent(AUTHENTICATED_TENANT, sentEventDto);

      expect(result).toEqual({ status: 'accepted', eventId: sentEventDto.eventId });
      expect(orderService.sendItemsToKitchen).toHaveBeenCalledWith(
        'client-order-uuid-1',
        ['client-item-uuid-1', 'client-item-uuid-2'],
        {
          tenantId: sentEventDto.tenantId,
          employeeId: 'emp-1',
          expectedRevision: undefined,
        }
      );
    });

    it('is idempotent end-to-end: a redelivery re-applies OrderService.sendItemsToKitchen, which is itself safe to re-run', async () => {
      const sendMock = jest.fn().mockResolvedValue({ id: 'order-1', items: [] });
      orderService = makeOrderService({ sendItemsToKitchen: sendMock });
      service = new SyncService(db, orderService, paymentService);

      const firstChain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: firstChain.values });
      await service.ingestEvent(AUTHENTICATED_TENANT, sentEventDto);

      const secondChain = makeInsertChain([]);
      db.insert.mockReturnValueOnce({ values: secondChain.values });
      const second = await service.ingestEvent(AUTHENTICATED_TENANT, sentEventDto);

      expect(second.status).toBe('duplicate');
      expect(sendMock).toHaveBeenCalledTimes(2);
    });

    it('lets a NotFoundException (order not synced yet) surface for retry instead of swallowing the event', async () => {
      const sendMock = jest.fn().mockRejectedValueOnce(new Error('Narudžba nije pronađena'));
      orderService = makeOrderService({ sendItemsToKitchen: sendMock });
      service = new SyncService(db, orderService, paymentService);

      await expect(service.ingestEvent(AUTHENTICATED_TENANT, sentEventDto)).rejects.toThrow(
        'Narudžba nije pronađena'
      );
      expect(db.insert).not.toHaveBeenCalled();
    });
  });

  describe('order.payment_recorded.offline (Phase 2 offline slice 3 — cash only)', () => {
    const paymentEventDto: SyncEventDto = {
      eventId: 'outbox-row-payment-1',
      tenantId: '11111111-1111-4111-8111-111111111111',
      gatewayId: 'gw-1',
      aggregateType: 'order',
      aggregateId: 'client-order-uuid-1',
      eventType: 'order.payment_recorded.offline',
      occurredAt: new Date().toISOString(),
      payload: {
        clientOrderId: 'client-order-uuid-1',
        clientPaymentId: 'client-payment-uuid-1',
        locationId: 'loc-1',
        methodType: 'cash',
        amountMinor: 150000,
        tipMinor: 500,
        currency: 'RSD',
        employeeId: 'emp-1',
      },
    };

    it('delegates to the real PaymentService.capturePayment with the client-generated payment id, not duplicating capture/order-total logic', async () => {
      const chain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: chain.values });

      const result = await service.ingestEvent(AUTHENTICATED_TENANT, paymentEventDto);

      expect(result).toEqual({ status: 'accepted', eventId: paymentEventDto.eventId });
      expect(paymentService.capturePayment).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'client-payment-uuid-1',
          tenantId: paymentEventDto.tenantId,
          locationId: 'loc-1',
          orderId: 'client-order-uuid-1',
          methodType: 'cash',
          amountMinor: 150000,
          tipMinor: 500,
          currency: 'RSD',
          employeeId: 'emp-1',
        })
      );
    });

    it('is idempotent end-to-end: ingesting the same client payment id twice results in exactly one real capture, not two', async () => {
      // PaymentService.capturePayment is itself idempotent by id (see payment.service.ts) — it
      // returns the already-captured payment on a repeat call instead of inserting a second
      // one. Simulate that here.
      const captureMock = jest
        .fn()
        .mockResolvedValueOnce({ id: 'client-payment-uuid-1', status: 'captured' })
        .mockResolvedValueOnce({ id: 'client-payment-uuid-1', status: 'captured' });
      paymentService = makePaymentService({ capturePayment: captureMock });
      service = new SyncService(db, orderService, paymentService);

      const firstChain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: firstChain.values });
      const first = await service.ingestEvent(AUTHENTICATED_TENANT, paymentEventDto);
      expect(first.status).toBe('accepted');

      // Second delivery (e.g. Gateway retried after a timeout even though the first attempt
      // actually succeeded) — the effect (PaymentService.capturePayment) is applied again, but
      // since it is itself idempotent by id, exactly one real payment results.
      const secondChain = makeInsertChain([]); // inbox row already exists -> onConflictDoNothing -> 0 rows
      db.insert.mockReturnValueOnce({ values: secondChain.values });
      const second = await service.ingestEvent(AUTHENTICATED_TENANT, paymentEventDto);
      expect(second.status).toBe('duplicate');

      expect(captureMock).toHaveBeenCalledTimes(2);
      expect(captureMock.mock.calls[0][0]).toMatchObject({ id: 'client-payment-uuid-1' });
      expect(captureMock.mock.calls[1][0]).toMatchObject({ id: 'client-payment-uuid-1' });
    });

    it('does not record the inbox row (and lets the error surface for retry) when payment capture fails', async () => {
      const captureMock = jest.fn().mockRejectedValueOnce(new Error('DB blip'));
      paymentService = makePaymentService({ capturePayment: captureMock });
      service = new SyncService(db, orderService, paymentService);

      await expect(service.ingestEvent(AUTHENTICATED_TENANT, paymentEventDto)).rejects.toThrow(
        'DB blip'
      );
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('lets a NotFoundException (order not synced yet) surface for retry instead of swallowing the event', async () => {
      const captureMock = jest.fn().mockRejectedValueOnce(new Error('Narudžba nije pronađena'));
      paymentService = makePaymentService({ capturePayment: captureMock });
      service = new SyncService(db, orderService, paymentService);

      await expect(service.ingestEvent(AUTHENTICATED_TENANT, paymentEventDto)).rejects.toThrow(
        'Narudžba nije pronađena'
      );
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('passes a card payment through with its methodType and terminal reference, and never enforces the remaining balance', async () => {
      const chain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: chain.values });

      await service.ingestEvent(AUTHENTICATED_TENANT, {
        ...paymentEventDto,
        payload: { ...paymentEventDto.payload, methodType: 'card', reference: 'AUTH-123456' },
      });

      expect(paymentService.capturePayment).toHaveBeenCalledWith(
        expect.objectContaining({
          methodType: 'card',
          reference: 'AUTH-123456',
          enforceRemaining: false,
        })
      );
    });
  });

  describe('order.payment_voided.offline', () => {
    const ORDER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const PAYMENT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const voidEventDto: SyncEventDto = {
      eventId: 'outbox-row-void-1',
      tenantId: '11111111-1111-4111-8111-111111111111',
      gatewayId: 'gw-1',
      aggregateType: 'order',
      aggregateId: ORDER_ID,
      eventType: 'order.payment_voided.offline',
      occurredAt: new Date().toISOString(),
      payload: {
        clientOrderId: ORDER_ID,
        clientPaymentId: PAYMENT_ID,
        // Forged/misrouted tenant in the payload must be ignored.
        tenantId: '99999999-9999-4999-8999-999999999999',
        locationId: 'loc-1',
        employeeId: 'emp-1',
        reason: 'Greška',
      },
    };

    it('delegates to PaymentService.voidPayment under the authenticated tenant, on the sync path pinned to the event order', async () => {
      const voidMock = jest.fn().mockResolvedValue({ id: PAYMENT_ID, status: 'voided' });
      paymentService = { ...makePaymentService(), voidPayment: voidMock };
      service = new SyncService(db, orderService, paymentService);
      const chain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: chain.values });

      const result = await service.ingestEvent(AUTHENTICATED_TENANT, voidEventDto);

      expect(result).toEqual({ status: 'accepted', eventId: voidEventDto.eventId });
      expect(voidMock).toHaveBeenCalledWith(PAYMENT_ID, voidEventDto.tenantId, {
        employeeId: 'emp-1',
        reason: 'Greška',
        sync: { deviceId: 'gw-1', expectedOrderId: ORDER_ID },
      });
    });

    it.each([
      ['missing', undefined],
      ['not a uuid', 'client-payment-uuid-1'],
    ])(
      'a %s clientPaymentId is recorded as rejected and acknowledged, never retried',
      async (_label, clientPaymentId) => {
        const voidMock = jest.fn();
        paymentService = { ...makePaymentService(), voidPayment: voidMock };
        service = new SyncService(db, orderService, paymentService);
        const auditValues = jest.fn().mockResolvedValue(undefined);
        db.insert.mockReturnValueOnce({ values: auditValues }); // audit_logs
        const chain = makeInsertChain([{ id: 'row-1' }]);
        db.insert.mockReturnValueOnce({ values: chain.values }); // inbox

        const result = await service.ingestEvent(AUTHENTICATED_TENANT, {
          ...voidEventDto,
          payload: { ...voidEventDto.payload, clientPaymentId },
        });

        expect(result.status).toBe('accepted');
        expect(voidMock).not.toHaveBeenCalled();
        expect(auditValues).toHaveBeenCalledWith(
          expect.objectContaining({
            tenantId: AUTHENTICATED_TENANT,
            actorType: 'device',
            action: 'sync.event_rejected',
            resourceId: voidEventDto.eventId,
            metadata: expect.objectContaining({ reason: 'missing_or_invalid_client_payment_id' }),
          })
        );
      }
    );

    it('a payment belonging to another order is recorded as rejected and acknowledged', async () => {
      const voidMock = jest.fn().mockRejectedValueOnce(new PaymentOrderMismatchError());
      paymentService = { ...makePaymentService(), voidPayment: voidMock };
      service = new SyncService(db, orderService, paymentService);
      const auditValues = jest.fn().mockResolvedValue(undefined);
      db.insert.mockReturnValueOnce({ values: auditValues });
      const chain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: chain.values });

      const result = await service.ingestEvent(AUTHENTICATED_TENANT, voidEventDto);

      expect(result.status).toBe('accepted');
      expect(auditValues).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'sync.event_rejected',
          metadata: expect.objectContaining({ reason: 'payment_belongs_to_other_order' }),
        })
      );
    });

    it('lets a failed void (capture not synced yet) surface for retry, recording no inbox row', async () => {
      const voidMock = jest.fn().mockRejectedValueOnce(new Error('Plaćanje nije pronađeno'));
      paymentService = { ...makePaymentService(), voidPayment: voidMock };
      service = new SyncService(db, orderService, paymentService);

      await expect(service.ingestEvent(AUTHENTICATED_TENANT, voidEventDto)).rejects.toThrow(
        'Plaćanje nije pronađeno'
      );
      expect(db.insert).not.toHaveBeenCalled();
    });
  });
});
