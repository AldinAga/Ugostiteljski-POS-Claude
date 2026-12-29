import {
  BadRequestException,
  ForbiddenException,
  UnprocessableEntityException,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import { parseEventTime, SyncService } from './sync.service';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { OrderItemNotFoundError, OrderNotOpenError } from '../orders/order.service';
import { SyncEventDto, findMalformedPayloadId } from './sync.dto';
import { PaymentNotFoundError, PaymentOrderMismatchError } from '../payments/payment.service';
import * as schemaModule from '../../database/schema';
import * as crypto from 'node:crypto';
import { EmployeeAssertionService } from '../auth/employee-assertion.service';
import { Ed25519Service } from '../../common/crypto/ed25519.service';

/**
 * Tenant of the AUTHENTICATED device that delivered the event — what
 * SyncDeviceAuthGuard resolves from the `X-Device-ID`/`X-Device-Credential` pair and
 * puts on `request.tenantId`. It is the ONLY tenancy source ingestEvent accepts; the
 * body's `tenantId` is a claim to be cross-checked, never a fallback (that fallback
 * used to let an anonymous POST write into any tenant's books).
 */
const AUTHENTICATED_TENANT = '11111111-1111-4111-8111-111111111111';
/**
 * The authenticated device itself (SyncDeviceAuthGuard's `request.deviceId`). Deliberately
 * NOT the body's `gatewayId` ('gw-1' in the fixtures): the audit actor must be this value.
 */
const AUTHENTICATED_DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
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

/**
 * Employee ids used by the void re-check. UUIDs because employees.id is a uuid column: a
 * non-uuid reaching the RBAC query would be a Postgres error, i.e. a retry loop, not a refusal.
 */
const MANAGER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
const WAITER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2';
/** Holds payments.void and orders.cancel_sent_item, but in OTHER_TENANT only. */
const FOREIGN_MANAGER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3';

/**
 * The REAL EmployeeAssertionService with a test key: offline voids now carry the assertion the
 * gateway verified, and the cloud verifies that same signed statement (the permission AS ASSERTED
 * at void time) instead of re-asking RBAC at sync time. The permission grants and the active-
 * employee lookup are the fakes, keyed on the tenant so FOREIGN_MANAGER's grants exist, just not
 * under the authenticated tenant.
 */
const SIGNING_KEYS = crypto.generateKeyPairSync('ed25519');
function makeAssertions() {
  const grants: Record<string, string[]> = {
    [`${AUTHENTICATED_TENANT}|${MANAGER}`]: [
      'payments.void',
      'orders.cancel_sent_item',
      'orders.add_item',
    ],
    [`${AUTHENTICATED_TENANT}|${WAITER}`]: ['orders.create', 'orders.add_item'],
    [`${OTHER_TENANT}|${FOREIGN_MANAGER}`]: ['payments.void', 'orders.cancel_sent_item'],
  };
  const active = new Set(Object.keys(grants));
  const rbac = {
    getEffectivePermissions: async (t: string, e: string) => grants[`${t}|${e}`] ?? [],
  };
  const changedAt = new Map<string, Date>();
  const employees = {
    findActiveInActiveTenant: jest.fn(async (t: string, e: string) =>
      active.has(`${t}|${e}`)
        ? { locationId: null, credentialsChangedAt: changedAt.get(`${t}|${e}`) ?? null }
        : null
    ),
  };
  const privateKey = SIGNING_KEYS.privateKey
    .export({ type: 'pkcs8', format: 'der' })
    .toString('base64');
  const config = {
    get: (key: string) =>
      key === 'employeeAssertion.privateKey'
        ? privateKey
        : key === 'employeeAssertion.keyId'
          ? 'k1'
          : undefined,
  };
  const service = new EmployeeAssertionService(
    rbac as any,
    employees as any,
    config as any,
    new Ed25519Service()
  );
  return Object.assign(service, {
    /** Test hook: the employee is deactivated (or their tenant suspended) after issue. */
    deactivate: (t: string, e: string) => active.delete(`${t}|${e}`),
    /** Test hook: the employee's PIN or role changed at this instant (employees.credentials_changed_at). */
    changeCredentials: (t: string, e: string, at: Date) => changedAt.set(`${t}|${e}`, at),
  });
}

// Captured once, before any spy: spying again in every beforeEach would wrap the previous spy.
const REAL_APPLY_EVENT = (SyncService.prototype as any).applyEvent;

describe('SyncService', () => {
  let db: any;
  let orderService: ReturnType<typeof makeOrderService>;
  let paymentService: ReturnType<typeof makePaymentService>;
  let assertions: ReturnType<typeof makeAssertions>;
  let fiscalMirror: any; // FiscalMirrorService double: { apply: jest.Mock }
  let service: SyncService;
  let managerAssertion: string;
  let waiterAssertion: string;
  let foreignAssertion: string;
  let ingestSpy: jest.SpyInstance;
  let defaultLocation = 'loc-default';
  const realIngest = SyncService.prototype.ingestEvent;

  afterEach(() => ingestSpy.mockRestore());

  /** The event as the gateway sends it: the verified assertion inside, occurredAt = void time. */
  function signed(event: SyncEventDto, assertion = managerAssertion): SyncEventDto {
    return {
      ...event,
      occurredAt: new Date().toISOString(),
      payload: { ...event.payload, employeeAssertion: assertion },
    };
  }

  /** Authorization refusals are 422 (cloud error envelope) so the gateway dead-letters them. */
  function expectAuditOnRefusal() {
    const auditValues = jest.fn().mockResolvedValue(undefined);
    db.insert.mockImplementation((table: unknown) => {
      if (table !== schemaModule.auditLogs) throw new Error('unexpected insert');
      return { values: auditValues };
    });
    return auditValues;
  }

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

  beforeEach(async () => {
    db = {
      insert: jest.fn(),
      // The accepted path writes the inbox row (and, for clock_skew, its audit row) in one
      // transaction; by default the transaction body runs against this same fake.
      transaction: jest.fn(async (fn: any) => fn(db)),
      // The order / cash session the location scope looks up: at the device's own location.
      select: jest.fn(() => ({
        // unitPriceMinor: the catalog price the till price is compared with; equal here, so no price-difference row.
        from: () => ({
          // where() is awaited directly by the modifier lookup (no rows) and limit()ed elsewhere.
          where: () =>
            Object.assign(Promise.resolve([]), {
              limit: async () => [{ locationId: defaultLocation, unitPriceMinor: 25000 }],
            }),
        }),
      })),
    };
    // Tests that are not about scoping call ingestEvent with three arguments; give them a bound
    // device whose location matches the event's own. A fourth argument (even undefined) is passed
    // through untouched, which is how the scope tests below state their device explicitly.
    ingestSpy = jest.spyOn(SyncService.prototype, 'ingestEvent').mockImplementation(function (
      this: SyncService,
      ...args: any[]
    ) {
      if (args.length < 4) {
        defaultLocation = (args[2]?.payload as any)?.locationId ?? 'loc-default';
        args[3] = defaultLocation;
      }
      return (realIngest as any).apply(this, args);
    });
    orderService = makeOrderService();
    paymentService = makePaymentService();
    assertions = makeAssertions();
    fiscalMirror = { apply: jest.fn().mockResolvedValue({ result: 'stored' }) };
    service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);
    // 'test.created' stands for "an event with nothing to apply" in the dedupe tests below. A real
    // unknown type is refused (see the unsupported-type tests), so the stub applies nothing only
    // for that placeholder and leaves every real type on its real handler.
    const realApply = REAL_APPLY_EVENT;
    jest.spyOn(SyncService.prototype as any, 'applyEvent').mockImplementation(function (
      this: SyncService,
      ...args: any[]
    ) {
      if (args[2]?.eventType === 'test.created') return Promise.resolve({});
      return realApply.apply(this, args);
    });
    managerAssertion = (await assertions.issue(AUTHENTICATED_TENANT, MANAGER)).assertion;
    waiterAssertion = (await assertions.issue(AUTHENTICATED_TENANT, WAITER)).assertion;
    foreignAssertion = (await assertions.issue(OTHER_TENANT, FOREIGN_MANAGER)).assertion;
  });

  it.each(['order.status_changed.offline', 'kds.something.new', 'nope'])(
    'an event type with no handler (%s) is rejected, never acked as accepted',
    async (eventType) => {
      const insertChain = makeInsertChain([{ id: 'row-1' }]);
      db.transaction = jest.fn(async (fn: any) =>
        fn({ insert: () => ({ values: insertChain.values }) })
      );
      const result = await service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, {
        ...dto,
        eventType,
      });
      expect(result).toMatchObject({ status: 'rejected', reason: 'unsupported_event_type' });
      expect(result.status).not.toBe('accepted');
    }
  );

  it('accepts a new event on first delivery', async () => {
    const chain = makeInsertChain([{ id: 'row-1' }]);
    db.insert.mockReturnValueOnce({ values: chain.values });

    const result = await service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, dto);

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

    const result = await service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, dto);

    expect(result).toEqual({ status: 'duplicate', eventId: dto.eventId });
  });

  it('applies the event under the AUTHENTICATED device tenant even when the body omits tenantId', async () => {
    const chain = makeInsertChain([{ id: 'row-1' }]);
    db.insert.mockReturnValueOnce({ values: chain.values });
    const { tenantId, ...bodyWithoutTenant } = dto;

    await service.ingestEvent(
      AUTHENTICATED_TENANT,
      AUTHENTICATED_DEVICE,
      bodyWithoutTenant as SyncEventDto
    );

    expect(chain.values).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: AUTHENTICATED_TENANT })
    );
  });

  it('rejects an event with no authenticated tenant (fails closed, never falls back to the body)', async () => {
    await expect(service.ingestEvent(undefined, AUTHENTICATED_DEVICE, dto)).rejects.toBeInstanceOf(
      BadRequestException
    );
    expect(db.insert).not.toHaveBeenCalled();
    expect(orderService.create).not.toHaveBeenCalled();
  });

  describe('cross-tenant claim (device authenticated for tenant A, event labelled tenant B)', () => {
    it('hard-rejects a body tenantId that disagrees with the authenticated device tenant', async () => {
      await expect(
        service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, {
          ...dto,
          tenantId: OTHER_TENANT,
        })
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
        service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, crossTenantOrderEvent)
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
        service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, crossTenantPaymentEvent)
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(paymentService.capturePayment).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('accepts a body tenantId that agrees with the authenticated device tenant', async () => {
      const chain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: chain.values });

      const result = await service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, {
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

    // Real UUIDs throughout: the DTO also validates ids (sync.dto.ts), and a body that failed on
    // an id would make the occurredAt rejections below pass for the wrong reason.
    const offlineOrderBody = {
      eventId: '0f1c6d3a-9d0e-4b0b-9b1e-0000000000d1',
      tenantId: '11111111-1111-4111-8111-111111111111',
      gatewayId: 'gw-1',
      aggregateType: 'order',
      aggregateId: '0f1c6d3a-9d0e-4b0b-9b1e-0000000000d2',
      eventType: 'order.created.offline',
      payload: {
        clientOrderId: '0f1c6d3a-9d0e-4b0b-9b1e-0000000000d2',
        locationId: '0f1c6d3a-9d0e-4b0b-9b1e-0000000000d3',
      },
    };

    it.each(['not-a-date', '2026-13-45T99:99:99Z', ''])(
      'rejects a malformed occurredAt (%p) with a 400 and never applies the order-creation effect',
      async (occurredAt) => {
        const rejection = await pipe.transform({ ...offlineOrderBody, occurredAt }, metadata).then(
          () => null,
          (e: unknown) => e
        );
        expect(rejection).toBeInstanceOf(BadRequestException);
        // Rejected for occurredAt, and for nothing else.
        const messages = (rejection as BadRequestException).getResponse() as { message: string[] };
        expect(messages.message).toHaveLength(1);
        expect(messages.message[0]).toContain('occurredAt');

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

      await service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, validated);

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

      const result = await service.ingestEvent(
        AUTHENTICATED_TENANT,
        AUTHENTICATED_DEVICE,
        orderEventDto
      );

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
      service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);

      const firstChain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: firstChain.values });
      const first = await service.ingestEvent(
        AUTHENTICATED_TENANT,
        AUTHENTICATED_DEVICE,
        orderEventDto
      );
      expect(first.status).toBe('accepted');

      // Second delivery (e.g. Gateway retried after a timeout even though the first attempt
      // actually succeeded) — the effect (OrderService.create) is applied again, but since it
      // is itself idempotent by id, exactly one real order results.
      const secondChain = makeInsertChain([]); // inbox row already exists -> onConflictDoNothing -> 0 rows
      db.insert.mockReturnValueOnce({ values: secondChain.values });
      const second = await service.ingestEvent(
        AUTHENTICATED_TENANT,
        AUTHENTICATED_DEVICE,
        orderEventDto
      );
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
      service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);

      await expect(
        service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, orderEventDto)
      ).rejects.toThrow('DB blip');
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

      const result = await service.ingestEvent(
        AUTHENTICATED_TENANT,
        AUTHENTICATED_DEVICE,
        itemEventDto
      );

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
      await service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, dto as any);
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
      service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);

      const firstChain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: firstChain.values });
      const first = await service.ingestEvent(
        AUTHENTICATED_TENANT,
        AUTHENTICATED_DEVICE,
        itemEventDto
      );
      expect(first.status).toBe('accepted');

      const secondChain = makeInsertChain([]); // redelivery -> inbox row already exists
      db.insert.mockReturnValueOnce({ values: secondChain.values });
      const second = await service.ingestEvent(
        AUTHENTICATED_TENANT,
        AUTHENTICATED_DEVICE,
        itemEventDto
      );
      expect(second.status).toBe('duplicate');

      expect(addItemMock).toHaveBeenCalledTimes(2);
      expect(addItemMock.mock.calls[0][1]).toMatchObject({ id: 'client-item-uuid-1' });
      expect(addItemMock.mock.calls[1][1]).toMatchObject({ id: 'client-item-uuid-1' });
    });

    it('lets a NotFoundException (order not synced yet) surface for retry instead of swallowing the event', async () => {
      const addItemMock = jest.fn().mockRejectedValueOnce(new Error('Narudžba nije pronađena'));
      orderService = makeOrderService({ addItem: addItemMock });
      service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);

      await expect(
        service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, itemEventDto)
      ).rejects.toThrow('Narudžba nije pronađena');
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

      const result = await service.ingestEvent(
        AUTHENTICATED_TENANT,
        AUTHENTICATED_DEVICE,
        sentEventDto
      );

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
      service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);

      const firstChain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: firstChain.values });
      await service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, sentEventDto);

      const secondChain = makeInsertChain([]);
      db.insert.mockReturnValueOnce({ values: secondChain.values });
      const second = await service.ingestEvent(
        AUTHENTICATED_TENANT,
        AUTHENTICATED_DEVICE,
        sentEventDto
      );

      expect(second.status).toBe('duplicate');
      expect(sendMock).toHaveBeenCalledTimes(2);
    });

    it('lets a NotFoundException (order not synced yet) surface for retry instead of swallowing the event', async () => {
      const sendMock = jest.fn().mockRejectedValueOnce(new Error('Narudžba nije pronađena'));
      orderService = makeOrderService({ sendItemsToKitchen: sendMock });
      service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);

      await expect(
        service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, sentEventDto)
      ).rejects.toThrow('Narudžba nije pronađena');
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

      const result = await service.ingestEvent(
        AUTHENTICATED_TENANT,
        AUTHENTICATED_DEVICE,
        paymentEventDto
      );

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
      service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);

      const firstChain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: firstChain.values });
      const first = await service.ingestEvent(
        AUTHENTICATED_TENANT,
        AUTHENTICATED_DEVICE,
        paymentEventDto
      );
      expect(first.status).toBe('accepted');

      // Second delivery (e.g. Gateway retried after a timeout even though the first attempt
      // actually succeeded) — the effect (PaymentService.capturePayment) is applied again, but
      // since it is itself idempotent by id, exactly one real payment results.
      const secondChain = makeInsertChain([]); // inbox row already exists -> onConflictDoNothing -> 0 rows
      db.insert.mockReturnValueOnce({ values: secondChain.values });
      const second = await service.ingestEvent(
        AUTHENTICATED_TENANT,
        AUTHENTICATED_DEVICE,
        paymentEventDto
      );
      expect(second.status).toBe('duplicate');

      expect(captureMock).toHaveBeenCalledTimes(2);
      expect(captureMock.mock.calls[0][0]).toMatchObject({ id: 'client-payment-uuid-1' });
      expect(captureMock.mock.calls[1][0]).toMatchObject({ id: 'client-payment-uuid-1' });
    });

    it('does not record the inbox row (and lets the error surface for retry) when payment capture fails', async () => {
      const captureMock = jest.fn().mockRejectedValueOnce(new Error('DB blip'));
      paymentService = makePaymentService({ capturePayment: captureMock });
      service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);

      await expect(
        service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, paymentEventDto)
      ).rejects.toThrow('DB blip');
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('lets a NotFoundException (order not synced yet) surface for retry instead of swallowing the event', async () => {
      const captureMock = jest.fn().mockRejectedValueOnce(new Error('Narudžba nije pronađena'));
      paymentService = makePaymentService({ capturePayment: captureMock });
      service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);

      await expect(
        service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, paymentEventDto)
      ).rejects.toThrow('Narudžba nije pronađena');
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('passes a card payment through with its methodType and terminal reference, and never enforces the remaining balance', async () => {
      const chain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: chain.values });

      await service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, {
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
        employeeId: MANAGER,
        reason: 'Greška',
      },
    };

    it('delegates to PaymentService.voidPayment under the authenticated tenant, on the sync path pinned to the event order', async () => {
      const voidMock = jest.fn().mockResolvedValue({ id: PAYMENT_ID, status: 'voided' });
      paymentService = { ...makePaymentService(), voidPayment: voidMock };
      service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);
      const chain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: chain.values });

      const result = await service.ingestEvent(
        AUTHENTICATED_TENANT,
        AUTHENTICATED_DEVICE,
        signed(voidEventDto)
      );

      expect(result).toEqual({ status: 'accepted', eventId: voidEventDto.eventId });
      // N1: the actor is the authenticated device, not the body's gatewayId 'gw-1'.
      expect(voidMock).toHaveBeenCalledWith(PAYMENT_ID, voidEventDto.tenantId, {
        employeeId: MANAGER,
        reason: 'Greška',
        sync: { deviceId: AUTHENTICATED_DEVICE, expectedOrderId: ORDER_ID },
      });
    });

    it('refuses an event with no authenticated device instead of falling back to gatewayId', async () => {
      const voidMock = jest.fn();
      paymentService = { ...makePaymentService(), voidPayment: voidMock };
      service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);

      await expect(
        service.ingestEvent(AUTHENTICATED_TENANT, undefined, voidEventDto)
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(voidMock).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    });

    /** Rejections write inbox then audit inside db.transaction; this records the order. */
    function mockRejectionTx(inboxRows: Array<{ id: string }>) {
      const writes: string[] = [];
      const auditValues = jest.fn().mockResolvedValue(undefined);
      const chain = makeInsertChain(inboxRows);
      const tx = {
        insert: jest.fn((table: unknown) => {
          const isInbox = table === schemaModule.syncInboxEvents;
          writes.push(isInbox ? 'inbox' : 'audit');
          return { values: isInbox ? chain.values : auditValues };
        }),
      };
      db.transaction = jest.fn((cb: (t: any) => unknown) => cb(tx));
      return { writes, auditValues };
    }

    it.each([
      ['missing', undefined],
      ['not a uuid', 'client-payment-uuid-1'],
    ])(
      'a %s clientPaymentId is recorded and acknowledged as rejected, never retried',
      async (_label, clientPaymentId) => {
        const voidMock = jest.fn();
        paymentService = { ...makePaymentService(), voidPayment: voidMock };
        service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);
        const { writes, auditValues } = mockRejectionTx([{ id: 'row-1' }]);

        const result = await service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, {
          ...voidEventDto,
          payload: { ...voidEventDto.payload, clientPaymentId },
        });

        // N2: the answer says what happened — not 'accepted'.
        expect(result).toEqual({ status: 'rejected', eventId: voidEventDto.eventId });
        expect(voidMock).not.toHaveBeenCalled();
        expect(writes).toEqual(['inbox', 'audit']);
        expect(db.insert).not.toHaveBeenCalled(); // both writes went through the transaction
        expect(auditValues).toHaveBeenCalledWith(
          expect.objectContaining({
            tenantId: AUTHENTICATED_TENANT,
            actorType: 'device',
            actorId: AUTHENTICATED_DEVICE,
            action: 'sync.event_rejected',
            resourceId: voidEventDto.eventId,
            metadata: expect.objectContaining({
              reason: 'missing_or_invalid_client_payment_id',
              claimedGatewayId: 'gw-1',
            }),
          })
        );
      }
    );

    it('a payment of another order is rejected and audited under the authenticated device, not the body gatewayId', async () => {
      const voidMock = jest.fn().mockRejectedValueOnce(new PaymentOrderMismatchError());
      paymentService = { ...makePaymentService(), voidPayment: voidMock };
      service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);
      const { auditValues } = mockRejectionTx([{ id: 'row-1' }]);

      const result = await service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, {
        ...signed(voidEventDto),
        gatewayId: 'someone-elses-gateway',
      });

      expect(result.status).toBe('rejected');
      expect(auditValues).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: AUTHENTICATED_DEVICE,
          action: 'sync.event_rejected',
          metadata: expect.objectContaining({
            reason: 'payment_belongs_to_other_order',
            claimedGatewayId: 'someone-elses-gateway',
          }),
        })
      );
      // N5: the rejected-event audit row keeps the payload but not the bearer assertion.
      const audited = auditValues.mock.calls[0][0].metadata.payload;
      expect(audited).toMatchObject({ clientPaymentId: PAYMENT_ID });
      expect(audited).not.toHaveProperty('employeeAssertion');
    });

    it('a redelivered rejected event is a duplicate and writes no second audit row', async () => {
      const voidMock = jest.fn().mockRejectedValueOnce(new PaymentOrderMismatchError());
      paymentService = { ...makePaymentService(), voidPayment: voidMock };
      service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);
      const { writes, auditValues } = mockRejectionTx([]); // inbox row already there

      const result = await service.ingestEvent(
        AUTHENTICATED_TENANT,
        AUTHENTICATED_DEVICE,
        signed(voidEventDto)
      );

      expect(result).toEqual({ status: 'duplicate', eventId: voidEventDto.eventId });
      expect(writes).toEqual(['inbox']);
      expect(auditValues).not.toHaveBeenCalled();
    });

    /**
     * Defence in depth behind the gateway's own employee check. The device credential is not an
     * employee, so the event must carry the cloud-signed assertion the gateway verified, and the
     * cloud verifies it again: signature, tenant, the named employee, the void time inside the
     * assertion's validity window, and the permission AS ASSERTED. The employee (and tenant) must
     * also still be active. A refusal is audited and answered 422 in cloud-api's error envelope,
     * which master's outbox dead-letters (visible to the operator), instead of a 2xx "rejected"
     * that the outbox would count as delivered.
     */
    describe('verifies the signed employee assertion carried in the event', () => {
      async function refused(event: SyncEventDto, reason: string) {
        const voidMock = jest.fn();
        paymentService = { ...makePaymentService(), voidPayment: voidMock };
        service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);
        const auditValues = expectAuditOnRefusal();

        const attempt = service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, event);

        await expect(attempt).rejects.toBeInstanceOf(UnprocessableEntityException);
        await attempt.catch((e: UnprocessableEntityException) => {
          expect(e.getStatus()).toBe(422);
          expect(String(e.message)).toContain(reason);
        });
        expect(voidMock).not.toHaveBeenCalled();
        expect(auditValues).toHaveBeenCalledWith(
          expect.objectContaining({
            tenantId: AUTHENTICATED_TENANT,
            actorType: 'device',
            actorId: AUTHENTICATED_DEVICE,
            action: 'sync.event_rejected',
            metadata: expect.objectContaining({ reason }),
          })
        );
      }

      it('applies a void whose assertion holds payments.void for the named employee', async () => {
        const voidMock = jest.fn().mockResolvedValue({ id: PAYMENT_ID, status: 'voided' });
        paymentService = { ...makePaymentService(), voidPayment: voidMock };
        service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);
        db.insert.mockReturnValueOnce({ values: makeInsertChain([{ id: 'row-1' }]).values });

        const result = await service.ingestEvent(
          AUTHENTICATED_TENANT,
          AUTHENTICATED_DEVICE,
          signed(voidEventDto)
        );

        expect(result.status).toBe('accepted');
        expect(voidMock).toHaveBeenCalled();
      });

      it('does not persist the bearer assertion in the inbox row (N5)', async () => {
        const voidMock = jest.fn().mockResolvedValue({ id: PAYMENT_ID, status: 'voided' });
        paymentService = { ...makePaymentService(), voidPayment: voidMock };
        service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);
        const chain = makeInsertChain([{ id: 'row-1' }]);
        db.insert.mockReturnValueOnce({ values: chain.values });

        await service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, signed(voidEventDto));

        const stored = (chain.values.mock.calls[0] as unknown as [{ payload: object }])[0].payload;
        expect(stored).toMatchObject({ clientPaymentId: PAYMENT_ID, employeeId: MANAGER });
        expect(stored).not.toHaveProperty('employeeAssertion');
      });

      it('refuses an event with no assertion (device say-so is not an employee)', async () => {
        await refused(
          { ...voidEventDto, occurredAt: new Date().toISOString() },
          'missing_employee_assertion'
        );
      });

      it('refuses an assertion whose employee lacks payments.void', async () => {
        await refused(
          signed(
            { ...voidEventDto, payload: { ...voidEventDto.payload, employeeId: WAITER } },
            waiterAssertion
          ),
          'employee_not_permitted'
        );
      });

      it('refuses an assertion for a different employee than the event names', async () => {
        await refused(
          signed({ ...voidEventDto, payload: { ...voidEventDto.payload, employeeId: WAITER } }),
          'employee_assertion_invalid'
        );
      });

      it('refuses an assertion of another tenant (cross-tenant employee id)', async () => {
        await refused(
          signed(
            { ...voidEventDto, payload: { ...voidEventDto.payload, employeeId: FOREIGN_MANAGER } },
            foreignAssertion
          ),
          'employee_assertion_invalid'
        );
      });

      it('refuses a forged signature', async () => {
        const decoded = JSON.parse(Buffer.from(managerAssertion, 'base64url').toString('utf8'));
        decoded.payload.permissions = ['payments.void', 'orders.cancel_sent_item'];
        decoded.payload.employee_id = WAITER;
        const forged = Buffer.from(JSON.stringify(decoded)).toString('base64url');
        await refused(
          signed(
            { ...voidEventDto, payload: { ...voidEventDto.payload, employeeId: WAITER } },
            forged
          ),
          'employee_assertion_invalid'
        );
      });

      it('refuses a void that happened outside the assertion validity window', async () => {
        const event = signed(voidEventDto);
        await refused(
          { ...event, occurredAt: new Date(Date.now() + 13 * 60 * 60 * 1000).toISOString() },
          'employee_assertion_invalid'
        );
      });

      it('refuses a void with no occurredAt (the window cannot be checked)', async () => {
        const { occurredAt: _omit, ...event } = signed(voidEventDto);
        await refused(event as SyncEventDto, 'employee_assertion_invalid');
      });

      it('refuses a void by an employee deactivated since (I1)', async () => {
        assertions.deactivate(AUTHENTICATED_TENANT, MANAGER);
        await refused(signed(voidEventDto), 'employee_inactive');
      });

      describe('a PIN or role change after the assertion was issued', () => {
        const MINUTE = 60_000;
        // `signed()` issues the assertion now; the change below is placed relative to that.
        it('refuses a void that happened after the change', async () => {
          assertions.changeCredentials(
            AUTHENTICATED_TENANT,
            MANAGER,
            new Date(Date.now() + 1 * MINUTE)
          );
          const event = signed(voidEventDto);
          await refused(
            { ...event, occurredAt: new Date(Date.now() + 10 * MINUTE).toISOString() },
            'employee_credentials_changed'
          );
        });

        it('gives a gateway clock a few minutes of slack after the change', async () => {
          assertions.changeCredentials(
            AUTHENTICATED_TENANT,
            MANAGER,
            new Date(Date.now() + 1 * MINUTE)
          );
          const voidMock = jest.fn().mockResolvedValue({ id: PAYMENT_ID, status: 'voided' });
          paymentService = { ...makePaymentService(), voidPayment: voidMock };
          service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);
          db.insert.mockReturnValueOnce({ values: makeInsertChain([{ id: 'row-1' }]).values });
          const result = await service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, {
            ...signed(voidEventDto),
            occurredAt: new Date(Date.now() + 2 * MINUTE).toISOString(),
          });
          expect(result.status).toBe('accepted');
        });

        it('keeps the refused void visible: the audit row carries when it happened', async () => {
          assertions.changeCredentials(
            AUTHENTICATED_TENANT,
            MANAGER,
            new Date(Date.now() + 1 * MINUTE)
          );
          const happened = new Date(Date.now() + 10 * MINUTE).toISOString();
          const auditValues = expectAuditOnRefusal();
          await expect(
            service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, {
              ...signed(voidEventDto),
              occurredAt: happened,
            })
          ).rejects.toBeInstanceOf(UnprocessableEntityException);
          expect(auditValues).toHaveBeenCalledWith(
            expect.objectContaining({
              metadata: expect.objectContaining({
                reason: 'employee_credentials_changed',
                occurredAt: happened,
              }),
            })
          );
        });

        it('still applies a void that happened before the change (offline, legitimate then)', async () => {
          assertions.changeCredentials(
            AUTHENTICATED_TENANT,
            MANAGER,
            new Date(Date.now() + 5 * MINUTE)
          );
          const event = signed(voidEventDto);
          const voidMock = jest.fn().mockResolvedValue({ id: PAYMENT_ID, status: 'voided' });
          paymentService = { ...makePaymentService(), voidPayment: voidMock };
          service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);
          db.insert.mockReturnValueOnce({ values: makeInsertChain([{ id: 'row-1' }]).values });
          const result = await service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, {
            ...event,
            occurredAt: new Date().toISOString(),
          });
          expect(result.status).toBe('accepted');
          expect(voidMock).toHaveBeenCalled();
        });

        it('does not touch an assertion issued after the change', async () => {
          assertions.changeCredentials(
            AUTHENTICATED_TENANT,
            MANAGER,
            new Date(Date.now() - 5 * MINUTE)
          );
          const voidMock = jest.fn().mockResolvedValue({ id: PAYMENT_ID, status: 'voided' });
          paymentService = { ...makePaymentService(), voidPayment: voidMock };
          service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);
          db.insert.mockReturnValueOnce({ values: makeInsertChain([{ id: 'row-1' }]).values });
          const result = await service.ingestEvent(
            AUTHENTICATED_TENANT,
            AUTHENTICATED_DEVICE,
            signed(voidEventDto)
          );
          expect(result.status).toBe('accepted');
          expect(voidMock).toHaveBeenCalled();
        });
      });

      it('a gateway-format occurredAt (SQLite "YYYY-MM-DD HH:MM:SS", UTC) is read as UTC', async () => {
        const voidMock = jest.fn().mockResolvedValue({ id: PAYMENT_ID, status: 'voided' });
        paymentService = { ...makePaymentService(), voidPayment: voidMock };
        service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);
        db.insert.mockReturnValueOnce({ values: makeInsertChain([{ id: 'row-1' }]).values });
        const sqliteNow = new Date().toISOString().slice(0, 19).replace('T', ' ');

        const result = await service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, {
          ...signed(voidEventDto),
          occurredAt: sqliteNow,
        });

        expect(result.status).toBe('accepted');
      });

      /**
       * Review N5: the test above only failed without the fix on a machine east of UTC. This one
       * forces such a zone, proves the forcing took effect (a bare local-time parse no longer equals
       * the UTC instant), and pins the parser's answer to the explicit instant.
       *
       * The zone is forced in a child process. Setting process.env.TZ inside a Jest test does not
       * reach Node's clock (the test sees a copy of the environment), so the in-process version of
       * this check only passed on machines already east of UTC and failed on every UTC server.
       */
      it('parseEventTime reads the SQLite form as UTC whatever the process time zone', () => {
        const script = `
          const { parseEventTime } = require(${JSON.stringify(require.resolve('./event-time'))});
          const iso = (d) => (d ? d.toISOString() : null);
          process.stdout.write(JSON.stringify({
            localParse: new Date('2026-10-01T10:00:00').toISOString(),
            sqlite: iso(parseEventTime('2026-10-01 10:00:00')),
            explicit: iso(parseEventTime('2026-10-01T10:00:00+02:00')),
          }));
        `;
        const out = JSON.parse(
          execFileSync(process.execPath, ['-r', 'ts-node/register/transpile-only', '-e', script], {
            cwd: path.resolve(__dirname, '../../..'),
            env: { ...process.env, TZ: 'Asia/Tokyo' }, // UTC+9, no DST
            encoding: 'utf8',
          })
        );

        // Liveness of the forcing: in UTC+9 a zone-less local parse is 9 h off the UTC instant.
        expect(out.localParse).not.toBe('2026-10-01T10:00:00.000Z');
        expect(out.sqlite).toBe('2026-10-01T10:00:00.000Z');
        // An explicit zone is honoured as given.
        expect(out.explicit).toBe('2026-10-01T08:00:00.000Z');
        expect(parseEventTime('not a date')).toBeNull();
        expect(parseEventTime(undefined)).toBeNull();
      });
    });

    describe('order.item_voided.offline (final review C1)', () => {
      const ITEM_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      const itemVoidDto: SyncEventDto = {
        ...voidEventDto,
        eventId: 'outbox-row-item-void-1',
        eventType: 'order.item_voided.offline',
        payload: {
          clientOrderId: ORDER_ID,
          clientItemId: ITEM_ID,
          // Forged/misrouted tenant in the payload must be ignored.
          tenantId: OTHER_TENANT,
          locationId: 'loc-1',
          employeeId: MANAGER,
          reason: 'Uklonjeno pre slanja u kuhinju',
        },
      };

      function withVoidItem(voidItem: jest.Mock) {
        orderService = { ...makeOrderService(), voidItem };
        service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);
      }

      it('delegates to OrderService.voidItem under the authenticated tenant', async () => {
        const voidItem = jest.fn().mockResolvedValue({ id: ORDER_ID, items: [] });
        withVoidItem(voidItem);
        db.insert.mockReturnValueOnce({ values: makeInsertChain([{ id: 'row-1' }]).values });

        const result = await service.ingestEvent(
          AUTHENTICATED_TENANT,
          AUTHENTICATED_DEVICE,
          signed(itemVoidDto)
        );

        expect(result).toEqual({ status: 'accepted', eventId: itemVoidDto.eventId });
        // The principal's tenant, which differs from the payload's forged OTHER_TENANT.
        expect(voidItem).toHaveBeenCalledWith(ORDER_ID, ITEM_ID, {
          tenantId: AUTHENTICATED_TENANT,
          employeeId: MANAGER,
          reason: 'Uklonjeno pre slanja u kuhinju',
          expectedRevision: undefined,
          allowSent: true,
        });
      });

      it('an order the cloud no longer has open is rejected and audited, not retried', async () => {
        withVoidItem(jest.fn().mockRejectedValueOnce(new OrderNotOpenError('Narudžba je closed')));
        const { auditValues } = mockRejectionTx([{ id: 'row-1' }]);

        const result = await service.ingestEvent(
          AUTHENTICATED_TENANT,
          AUTHENTICATED_DEVICE,
          signed(itemVoidDto)
        );

        expect(result).toEqual({ status: 'rejected', eventId: itemVoidDto.eventId });
        expect(auditValues).toHaveBeenCalledWith(
          expect.objectContaining({
            actorId: AUTHENTICATED_DEVICE,
            action: 'sync.event_rejected',
            metadata: expect.objectContaining({ reason: 'order_not_open' }),
          })
        );
      });

      it('a malformed clientItemId is rejected without touching the order', async () => {
        const voidItem = jest.fn();
        withVoidItem(voidItem);
        mockRejectionTx([{ id: 'row-1' }]);

        const result = await service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, {
          ...itemVoidDto,
          payload: { ...itemVoidDto.payload, clientItemId: 'not-a-uuid' },
        });

        expect(result.status).toBe('rejected');
        expect(voidItem).not.toHaveBeenCalled();
      });

      /**
       * Ruling: a pending line is taken back with orders.add_item, a line already sent to the
       * kitchen needs orders.cancel_sent_item. The gateway decided which at void time and says so
       * in `wasSent`; the cloud checks THAT key against the permissions the signed assertion held
       * at void time. A `wasSent:false` claim is also cross-checked against the cloud's own copy:
       * OrderService.voidItem runs with allowSent=false and refuses a line it already sees past
       * pending (per-aggregate order means its sent event came first).
       */
      it.each([
        ['a waiter removing a PENDING item', WAITER, false, 'accepted'],
        ['a waiter voiding a SENT item', WAITER, true, 'employee_not_permitted'],
        ['a manager voiding a SENT item', MANAGER, true, 'accepted'],
        // An event from before wasSent existed is judged as the stricter case.
        ['a waiter, event without wasSent', WAITER, undefined, 'employee_not_permitted'],
      ])('%s: %s', async (_label, employeeId, wasSent, outcome) => {
        const voidItem = jest.fn().mockResolvedValue({ id: ORDER_ID, items: [] });
        withVoidItem(voidItem);
        const assertion = employeeId === WAITER ? waiterAssertion : managerAssertion;
        const event = signed(
          { ...itemVoidDto, payload: { ...itemVoidDto.payload, employeeId, wasSent } },
          assertion
        );

        if (outcome === 'accepted') {
          db.insert.mockReturnValueOnce({ values: makeInsertChain([{ id: 'row-1' }]).values });
          const result = await service.ingestEvent(
            AUTHENTICATED_TENANT,
            AUTHENTICATED_DEVICE,
            event
          );
          expect(result.status).toBe('accepted');
          // Pending claim: the cloud's claim allow-lists pending only. Sent: allowed.
          expect(voidItem).toHaveBeenCalledWith(
            ORDER_ID,
            ITEM_ID,
            expect.objectContaining({ allowSent: wasSent === true })
          );
        } else {
          const auditValues = expectAuditOnRefusal();
          await expect(
            service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, event)
          ).rejects.toBeInstanceOf(UnprocessableEntityException);
          expect(voidItem).not.toHaveBeenCalled();
          expect(auditValues).toHaveBeenCalledWith(
            expect.objectContaining({ metadata: expect.objectContaining({ reason: outcome }) })
          );
        }
      });

      it('wasSent:false for a line the cloud already sees past pending is refused 422, not applied', async () => {
        withVoidItem(
          jest
            .fn()
            .mockRejectedValueOnce(
              new ForbiddenException('Nemate dozvolu za storniranje stavke poslate u kuhinju.')
            )
        );
        const auditValues = expectAuditOnRefusal();

        await expect(
          service.ingestEvent(
            AUTHENTICATED_TENANT,
            AUTHENTICATED_DEVICE,
            signed(
              {
                ...itemVoidDto,
                payload: { ...itemVoidDto.payload, employeeId: WAITER, wasSent: false },
              },
              waiterAssertion
            )
          )
        ).rejects.toBeInstanceOf(UnprocessableEntityException);
        expect(auditValues).toHaveBeenCalledWith(
          expect.objectContaining({
            metadata: expect.objectContaining({ reason: 'item_already_sent_on_cloud' }),
          })
        );
      });

      it('refuses an item void with no assertion', async () => {
        const voidItem = jest.fn();
        withVoidItem(voidItem);
        expectAuditOnRefusal();
        await expect(
          service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, {
            ...itemVoidDto,
            occurredAt: new Date().toISOString(),
          })
        ).rejects.toBeInstanceOf(UnprocessableEntityException);
        expect(voidItem).not.toHaveBeenCalled();
      });

      it('an ORDER that has not synced yet surfaces 404 for retry, recording no inbox row', async () => {
        withVoidItem(
          jest.fn().mockRejectedValueOnce(new NotFoundException('Narudžba nije pronađena'))
        );

        await expect(
          service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, signed(itemVoidDto))
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(db.insert).not.toHaveBeenCalled();
      });

      // Review D2: the order is here but the item never will be -- its order.item_added.offline
      // was refused (e.g. not a catalog product) and dead-lettered. The gateway sends an order's
      // events in order, so a 404 here was retried forever at the head of the order's queue and
      // held every later event of the bill (payments included) behind it.
      it('an item unknown on an order the cloud HAS is refused 422 and audited, so it dead-letters', async () => {
        withVoidItem(jest.fn().mockRejectedValueOnce(new OrderItemNotFoundError()));
        const auditValues = expectAuditOnRefusal();

        const attempt = service.ingestEvent(
          AUTHENTICATED_TENANT,
          AUTHENTICATED_DEVICE,
          signed(itemVoidDto)
        );

        await expect(attempt).rejects.toBeInstanceOf(UnprocessableEntityException);
        await attempt.catch((e: UnprocessableEntityException) => {
          expect(e.getStatus()).toBe(422);
          expect(String(e.message)).toContain('item_not_on_cloud');
        });
        expect(auditValues).toHaveBeenCalledWith(
          expect.objectContaining({
            tenantId: AUTHENTICATED_TENANT,
            actorId: AUTHENTICATED_DEVICE,
            action: 'sync.event_rejected',
            metadata: expect.objectContaining({ reason: 'item_not_on_cloud' }),
          })
        );
      });
    });

    describe('a payment void whose capture never reached the cloud (review D2)', () => {
      function withMissingPayment(orderRows: Array<{ id: string }>) {
        const voidMock = jest.fn().mockRejectedValueOnce(new PaymentNotFoundError());
        paymentService = { ...makePaymentService(), voidPayment: voidMock };
        service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);
        // The order sits at the device's location, as the location scope reads it first.
        const where = jest.fn(() => ({
          limit: jest.fn(async () => orderRows.map((r) => ({ ...r, locationId: defaultLocation }))),
        }));
        db.select = jest.fn(() => ({ from: jest.fn(() => ({ where })) }));
        return { where };
      }

      it('order known, payment unknown: refused 422 and audited, so it dead-letters', async () => {
        withMissingPayment([{ id: ORDER_ID }]);
        const auditValues = expectAuditOnRefusal();

        await expect(
          service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, signed(voidEventDto))
        ).rejects.toBeInstanceOf(UnprocessableEntityException);
        expect(auditValues).toHaveBeenCalledWith(
          expect.objectContaining({
            metadata: expect.objectContaining({ reason: 'payment_not_on_cloud' }),
          })
        );
      });

      it('order unknown too: 404 for retry (the order may still arrive), nothing recorded', async () => {
        withMissingPayment([]);

        await expect(
          service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, signed(voidEventDto))
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(db.insert).not.toHaveBeenCalled();
      });

      it('looks the order up under the AUTHENTICATED tenant, not the payload one', async () => {
        const { where } = withMissingPayment([{ id: ORDER_ID }]);
        expectAuditOnRefusal();

        await service
          .ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, signed(voidEventDto))
          .catch(() => undefined);

        // The bound values of the WHERE (drizzle Param chunks), read without rendering SQL.
        const params: unknown[] = [];
        const walk = (node: any): void => {
          for (const c of node?.queryChunks ?? []) {
            if (c?.constructor?.name === 'Param') params.push(c.value);
            else if (Array.isArray(c?.queryChunks)) walk(c);
          }
        };
        walk((where.mock.calls[0] as unknown[])[0]);
        expect(params).toEqual(expect.arrayContaining([ORDER_ID, AUTHENTICATED_TENANT]));
        expect(params).not.toContain(OTHER_TENANT);
      });
    });

    it('lets a failed void (capture not synced yet) surface for retry, recording no inbox row', async () => {
      const voidMock = jest.fn().mockRejectedValueOnce(new Error('Plaćanje nije pronađeno'));
      paymentService = { ...makePaymentService(), voidPayment: voidMock };
      service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);

      await expect(
        service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, signed(voidEventDto))
      ).rejects.toThrow('Plaćanje nije pronađeno');
      expect(db.insert).not.toHaveBeenCalled();
    });
  });

  describe('fiscal.document.* (mirror)', () => {
    const LOCATION = '22222222-2222-4222-8222-222222222222';
    const fiscalDto = (eventType: string): SyncEventDto => ({
      eventId: 'outbox-fiscal-1',
      gatewayId: 'gw-1',
      aggregateType: 'fiscal_document',
      aggregateId: 'a'.repeat(32),
      eventType,
      occurredAt: '2026-12-08T10:00:01.000Z',
      payload: {
        id: 'a'.repeat(32),
        tenant_id: AUTHENTICATED_TENANT,
        location_id: LOCATION,
        request_payload: '{"items":["buyer data"]}',
        invoice_image_base64: 'IMAGE',
        // A cloud-signed bearer credential; the gateway sends it snake_case on refund/copy.
        employee_assertion: 'SECRET.TOKEN',
      },
    });
    const leaks = (v: unknown) => JSON.stringify(v).includes('SECRET.TOKEN');

    it.each(['fiscal.document.created', 'fiscal.document.failed'])(
      'hands %s to the mirror under the AUTHENTICATED tenant and device location, then records the inbox row',
      async (eventType) => {
        const chain = makeInsertChain([{ id: 'row-1' }]);
        db.insert.mockReturnValueOnce({ values: chain.values });
        const event = fiscalDto(eventType);

        const result = await service.ingestEvent(
          AUTHENTICATED_TENANT,
          AUTHENTICATED_DEVICE,
          event,
          LOCATION
        );

        expect(fiscalMirror.apply).toHaveBeenCalledWith(
          AUTHENTICATED_TENANT,
          eventType,
          event.payload,
          LOCATION,
          event.occurredAt
        );
        expect(result).toEqual({ status: 'accepted', eventId: event.eventId });
        expect(chain.values).toHaveBeenCalledWith(
          expect.objectContaining({ tenantId: AUTHENTICATED_TENANT, eventType })
        );
        // the inbox row is a long-lived copy: the bearer must not be in it
        expect(leaks((chain.values.mock.calls[0] as any[])[0].payload)).toBe(false);
      }
    );

    it('a replay still acknowledges as a duplicate (mirror is idempotent, inbox dedups)', async () => {
      fiscalMirror.apply.mockResolvedValue({ result: 'unchanged' });
      db.insert.mockReturnValueOnce({ values: makeInsertChain([]).values });
      const result = await service.ingestEvent(
        AUTHENTICATED_TENANT,
        AUTHENTICATED_DEVICE,
        fiscalDto('fiscal.document.created')
      );
      expect(result.status).toBe('duplicate');
    });

    it('a document the mirror cannot hold is recorded as rejected and audited, never retried', async () => {
      fiscalMirror.apply.mockResolvedValue({ result: 'rejected', reason: 'no valid tenant_id' });
      const writes: string[] = [];
      const inboxValues: any[] = [];
      const auditValues = jest.fn(async () => void writes.push('audit'));
      const tx = {
        insert: (table: unknown) =>
          table === schemaModule.auditLogs
            ? { values: auditValues }
            : {
                values: (v: unknown) => (
                  inboxValues.push(v),
                  {
                    onConflictDoNothing: () => ({
                      returning: async () => {
                        writes.push('inbox');
                        return [{ id: 'row-1' }];
                      },
                    }),
                  }
                ),
              },
      };
      db.transaction = jest.fn(async (fn: (t: unknown) => unknown) => fn(tx));

      const result = await service.ingestEvent(
        AUTHENTICATED_TENANT,
        AUTHENTICATED_DEVICE,
        fiscalDto('fiscal.document.created')
      );

      expect(result.status).toBe('rejected');
      expect(writes).toEqual(['inbox', 'audit']);
      expect(auditValues).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: AUTHENTICATED_TENANT,
          action: 'sync.event_rejected',
          metadata: expect.objectContaining({ reason: 'no valid tenant_id' }),
        })
      );
      // The audit row must not become a second copy of the receipt image and the request.
      const audited = (auditValues.mock.calls[0] as any[])[0].metadata.payload;
      expect(audited).toMatchObject({ id: 'a'.repeat(32) });
      expect(audited).not.toHaveProperty('request_payload');
      expect(audited).not.toHaveProperty('invoice_image_base64');
      expect(leaks(audited)).toBe(false);
      expect(leaks(inboxValues)).toBe(false);
    });

    it('a document of another tenant is a 403 and records nothing', async () => {
      fiscalMirror.apply.mockResolvedValue({
        result: 'refused',
        code: 'SYNC_EVENT_TENANT_MISMATCH',
        reason: 'document tenant differs',
      });
      await expect(
        service.ingestEvent(
          AUTHENTICATED_TENANT,
          AUTHENTICATED_DEVICE,
          fiscalDto('fiscal.document.created')
        )
      ).rejects.toThrow(new ForbiddenException('SYNC_EVENT_TENANT_MISMATCH'));
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('a document of another location is audited and refused with 422', async () => {
      fiscalMirror.apply.mockResolvedValue({
        result: 'refused',
        code: 'SYNC_EVENT_LOCATION_MISMATCH',
        reason: 'document location differs',
      });
      const auditValues = expectAuditOnRefusal();
      await expect(
        service.ingestEvent(
          AUTHENTICATED_TENANT,
          AUTHENTICATED_DEVICE,
          fiscalDto('fiscal.document.failed'),
          LOCATION
        )
      ).rejects.toThrow(UnprocessableEntityException);
      expect(auditValues).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'sync.event_rejected' })
      );
      expect(leaks((auditValues.mock.calls[0] as any[])[0])).toBe(false);
    });

    it('a transient mirror failure surfaces for retry and records no inbox row', async () => {
      fiscalMirror.apply.mockRejectedValue(new Error('connection reset'));
      await expect(
        service.ingestEvent(
          AUTHENTICATED_TENANT,
          AUTHENTICATED_DEVICE,
          fiscalDto('fiscal.document.created')
        )
      ).rejects.toThrow('connection reset');
      expect(db.insert).not.toHaveBeenCalled();
    });

    describe('payload id validation (400 at the DTO boundary, so the gateway dead-letters)', () => {
      const check = (eventType: string, payload: Record<string, unknown>) =>
        findMalformedPayloadId(eventType, 'a'.repeat(32), payload);

      it.each(['fiscal.document.created', 'fiscal.document.failed'])('%s', (t) => {
        expect(check(t, { location_id: LOCATION })).toBeNull();
        expect(check(t, { location_id: LOCATION, order_id: null })).toBeNull();
        // order_id is the REAL order id now; the gateway's 'advance:<id>' key is order_key
        expect(check(t, { location_id: LOCATION, order_id: 'advance:' + LOCATION })).toBe(
          'payload.order_id'
        );
        expect(check(t, { location_id: LOCATION, employee_id: LOCATION })).toBeNull();
        expect(check(t, { location_id: LOCATION, employee_id: 'nope' })).toBe(
          'payload.employee_id'
        );
        expect(check(t, { location_id: LOCATION, employee_id: null })).toBeNull();
        expect(check(t, { location_id: 'nope' })).toBe('payload.location_id');
        expect(check(t, {})).toBe('payload.location_id');
        expect(check(t, { location_id: LOCATION, order_id: '' })).toBe('payload.order_id');
        expect(check(t, { location_id: LOCATION, order_id: 'order-1' })).toBe('payload.order_id');
      });
    });
  });

  describe('fiscal storno approval carried in a fiscal.document.created event', () => {
    const LOCATION = '22222222-2222-4222-8222-222222222222';
    const event = (payload: Record<string, unknown>): SyncEventDto => ({
      ...dto,
      eventType: 'fiscal.document.created',
      payload: { tenant_id: AUTHENTICATED_TENANT, location_id: LOCATION, ...payload },
    });
    const ingest = (e: SyncEventDto) => {
      const chain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValue({ values: chain.values });
      return service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, e, LOCATION);
    };
    const sentToMirror = () => fiscalMirror.apply.mock.calls[0][2] as Record<string, unknown>;
    const approvalFor = async (approver: string, requester: string) =>
      (
        await assertions.issueApproval({
          tenantId: AUTHENTICATED_TENANT,
          approverId: approver,
          requesterId: requester,
          documentId: 'orig-1',
        })
      ).approval;

    it('hands the mirror the approver once the token verifies for that approver and requester', async () => {
      const approval = await approvalFor(MANAGER, WAITER);
      await ingest(
        event({
          employee_id: WAITER,
          approved_by_employee_id: MANAGER,
          approval_assertion: approval,
        })
      );
      expect(sentToMirror()).toMatchObject({ approved_by_employee_id: MANAGER });
    });

    it('never hands the mirror (or the inbox) the raw approval token', async () => {
      const approval = await approvalFor(MANAGER, WAITER);
      const chain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValue({ values: chain.values });
      await service.ingestEvent(
        AUTHENTICATED_TENANT,
        AUTHENTICATED_DEVICE,
        event({
          employee_id: WAITER,
          approved_by_employee_id: MANAGER,
          approval_assertion: approval,
        }),
        LOCATION
      );
      expect(sentToMirror()).not.toHaveProperty('approval_assertion');
      expect(JSON.stringify(chain.values.mock.calls)).not.toContain(approval);
    });

    it.each([
      ['a token for another approver', () => approvalFor(WAITER, WAITER)],
      ['a token for another requester', () => approvalFor(MANAGER, MANAGER)],
      ['no token at all', async () => undefined],
      ['garbage', async () => 'not-a-token'],
    ])('drops the approver (stores none) for %s', async (_n, token) => {
      await ingest(
        event({
          employee_id: WAITER,
          approved_by_employee_id: MANAGER,
          ...(token ? { approval_assertion: await token() } : {}),
        })
      );
      expect(sentToMirror().approved_by_employee_id).toBeNull();
    });

    it('still mirrors the document, without an approver, when the verifier itself throws', async () => {
      const approval = await approvalFor(MANAGER, WAITER);
      jest.spyOn(assertions, 'verifyApproval').mockImplementation(() => {
        throw new Error('no signing key');
      });
      await ingest(
        event({
          employee_id: WAITER,
          approved_by_employee_id: MANAGER,
          approval_assertion: approval,
        })
      );
      expect(fiscalMirror.apply).toHaveBeenCalledTimes(1);
      expect(sentToMirror().approved_by_employee_id).toBeNull();
    });

    it('leaves an event with no approver alone', async () => {
      await ingest(event({ employee_id: WAITER }));
      expect(sentToMirror().approved_by_employee_id ?? null).toBeNull();
    });
  });

  /**
   * Location scope (both voids, and a device bound to no location). The check runs before the
   * void's own authorization, so these events need no signed assertion: a refusal here means the
   * void was never reached.
   */
  describe('location scope of offline events', () => {
    const DEVICE_LOCATION = '22222222-2222-4222-8222-222222222222';
    const OTHER_LOCATION = '88888888-8888-4888-8888-888888888888';
    const ORDER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const event = (eventType: string, payload: Record<string, unknown>): SyncEventDto => ({
      eventId: crypto.randomUUID(),
      gatewayId: 'gw-1',
      aggregateType: 'order',
      aggregateId: ORDER,
      eventType,
      occurredAt: new Date().toISOString(),
      payload: { clientOrderId: ORDER, ...payload },
    });
    const voidPaymentEvent = () =>
      event('order.payment_voided.offline', {
        clientPaymentId: crypto.randomUUID(),
        employeeId: MANAGER,
      });
    const voidItemEvent = () =>
      event('order.item_voided.offline', {
        clientItemId: crypto.randomUUID(),
        employeeId: MANAGER,
      });
    const orderAt = (locationId: string) =>
      (db.select = jest.fn(() => ({
        from: () => ({ where: () => ({ limit: async () => [{ locationId }] }) }),
      })));

    let voidPayment: jest.Mock;
    let voidItem: jest.Mock;
    beforeEach(() => {
      voidPayment = jest.fn();
      voidItem = jest.fn();
      orderService = { ...makeOrderService(), voidItem } as any;
      paymentService = { ...makePaymentService(), voidPayment } as any;
      service = new SyncService(db, orderService, paymentService, assertions, fiscalMirror);
    });

    it.each([
      ['payment void', voidPaymentEvent],
      ['item void', voidItemEvent],
    ])(
      'refuses a %s on an order of a sibling location (422), audited, nothing voided',
      async (_n, make) => {
        orderAt(OTHER_LOCATION);
        const audit = expectAuditOnRefusal();
        const e = signed(make());

        await expect(
          service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, e, DEVICE_LOCATION)
        ).rejects.toBeInstanceOf(UnprocessableEntityException);

        expect(voidPayment).not.toHaveBeenCalled();
        expect(voidItem).not.toHaveBeenCalled();
        expect(audit).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'sync.event_rejected',
            resourceId: e.eventId,
            metadata: expect.objectContaining({
              reason: expect.stringContaining('order location'),
            }),
          })
        );
      }
    );

    it.each([
      ['payment void', voidPaymentEvent],
      ['item void', voidItemEvent],
    ])('refuses a %s that names a sibling locationId in its payload', async (_n, make) => {
      orderAt(DEVICE_LOCATION);
      expectAuditOnRefusal();
      const e = signed(make());
      e.payload = { ...e.payload, locationId: OTHER_LOCATION };

      await expect(
        service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, e, DEVICE_LOCATION)
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(voidPayment).not.toHaveBeenCalled();
      expect(voidItem).not.toHaveBeenCalled();
    });

    it.each([
      ['order.item_added.offline', { clientItemId: crypto.randomUUID(), productName: 'Kafa' }],
      ['order.sent_to_kitchen.offline', { itemIds: [crypto.randomUUID()] }],
      ['order.payment_recorded.offline', { clientPaymentId: crypto.randomUUID(), amountMinor: 1 }],
      ['order.payment_voided.offline', { clientPaymentId: crypto.randomUUID() }],
      ['order.item_voided.offline', { clientItemId: crypto.randomUUID() }],
      ['fiscal.document.created', { invoice_number: 'x' }],
    ])(
      'refuses %s from a device bound to no location (422), audited, nothing applied',
      async (type, payload) => {
        const audit = expectAuditOnRefusal();
        const e = event(type, payload);

        await expect(
          service.ingestEvent(AUTHENTICATED_TENANT, AUTHENTICATED_DEVICE, e, undefined)
        ).rejects.toBeInstanceOf(UnprocessableEntityException);

        expect(orderService.addItem).not.toHaveBeenCalled();
        expect(orderService.sendItemsToKitchen).not.toHaveBeenCalled();
        expect(paymentService.capturePayment).not.toHaveBeenCalled();
        expect(voidPayment).not.toHaveBeenCalled();
        expect(voidItem).not.toHaveBeenCalled();
        expect(fiscalMirror.apply).not.toHaveBeenCalled();
        expect(audit).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'sync.event_rejected',
            metadata: expect.objectContaining({
              reason: 'the authenticated device is not bound to a location',
            }),
          })
        );
      }
    );

    it('still lets a device bound to no location create an order', async () => {
      const chain = makeInsertChain([{ id: 'row-1' }]);
      db.insert.mockReturnValueOnce({ values: chain.values });
      const result = await service.ingestEvent(
        AUTHENTICATED_TENANT,
        AUTHENTICATED_DEVICE,
        event('order.created.offline', { locationId: DEVICE_LOCATION }),
        undefined
      );
      expect(result.status).toBe('accepted');
      expect(orderService.create).toHaveBeenCalledTimes(1);
    });
  });
});
