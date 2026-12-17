import { ConflictException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { InventoryService } from './inventory.service';
import { NotificationsService } from '../notifications/notifications.service';
import * as schema from '../../database/schema';

// Mock database implementation.
//
// Drizzle's query builder is a chainable, thenable object: calls like
// `.select().from(x).where(y)` or `.insert(x).values(y)` resolve directly
// (without an explicit terminal call) to an array of rows, while
// `.returning()` is an explicit terminal that resolves separately. The mock
// below mirrors both behaviors: the shared chain object is itself thenable
// (resolving to `mock.__queryResult`, configurable per test) for chains that
// are awaited directly, while `.returning()` remains a separate jest mock so
// tests can configure insert/update results independently.
//
// NOTE: `.then` is deliberately NOT attached inside this factory. NestJS's
// DI container detects any factory return value with a `.then` method and
// awaits it as a promise before injecting it — which would immediately
// unwrap this mock into `mock.__queryResult` (an empty array) at module
// compile time. Instead, `.then` is attached in `beforeEach` after DI
// resolution has completed (see below).
const mockDatabase = () => {
  const mock: any = {
    insert: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    select: jest.fn(),
    from: jest.fn(() => mock),
    where: jest.fn(() => mock),
    for: jest.fn(() => mock),
    and: jest.fn(() => mock),
    or: jest.fn(() => mock),
    orderBy: jest.fn(() => mock),
    limit: jest.fn(() => mock),
    offset: jest.fn(() => mock),
    values: jest.fn(() => mock),
    set: jest.fn(() => mock),
    onConflictDoUpdate: jest.fn(() => mock),
    onConflictDoNothing: jest.fn(() => mock),
    returning: jest.fn(),
    // Transactional methods (recordAdjustment/recordWastage/recordTransfer/
    // receivePurchaseOrder/postStockCount) call `this.db.transaction(cb)` and
    // pass `tx` through to every query — since this mock's chain already
    // supports every method those callers use, just hand the same mock back
    // as `tx` rather than building a separate transaction-scoped double.
    transaction: jest.fn((cb: any) => cb(mock)),
  };

  // Mock return values for common operations
  mock.insert.mockReturnValue(mock);
  mock.update.mockReturnValue(mock);
  mock.delete.mockReturnValue(mock);
  mock.select.mockReturnValue(mock);
  mock.returning.mockResolvedValue([]);

  // Chains awaited without `.returning()` (e.g. `select().from().where()`)
  // resolve to this array. Tests may set it before invoking the service.
  mock.__queryResult = [];

  return mock;
};

describe('InventoryService', () => {
  let service: InventoryService;
  let mockDb: any;
  let mockNotifications: { raiseEvent: jest.Mock };

  beforeEach(async () => {
    mockNotifications = {
      raiseEvent: jest.fn().mockResolvedValue({ evaluation: {}, deliveries: [] }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        { provide: 'DRIZZLE_DB', useFactory: mockDatabase },
        { provide: NotificationsService, useValue: mockNotifications },
      ],
    }).compile();

    service = module.get<InventoryService>(InventoryService);
    mockDb = module.get('DRIZZLE_DB');

    // Attach thenable behavior now that DI resolution is complete (see the
    // note on `mockDatabase` above for why this can't happen inside the
    // factory itself).
    mockDb.then = (onFulfilled: any, onRejected: any) =>
      Promise.resolve(mockDb.__queryResult).then(onFulfilled, onRejected);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('Units of Measure', () => {
    it('should create a unit of measure', async () => {
      const createData = {
        tenantId: 'tenant-123',
        code: 'kg',
        name: 'Kilogram',
        abbreviation: 'kg',
        type: 'weight',
        isBaseUnit: true,
      };

      mockDb.returning.mockResolvedValueOnce([{ id: 'test-uom-1', ...createData }]);
      const result = await service['createUnitOfMeasure'](createData);

      expect(mockDb.insert).toHaveBeenCalledWith(schema.unitsOfMeasure);
      expect(mockDb.values).toHaveBeenCalledWith(expect.objectContaining(createData));
      expect(result).toBeDefined();
    });

    it('should create a unit of measure with base unit reference', async () => {
      const createData = {
        tenantId: 'tenant-123',
        code: 'g',
        name: 'Gram',
        abbreviation: 'g',
        type: 'weight',
        baseUnitId: 'base-uom-1',
        isBaseUnit: false,
      };

      // The base unit lookup (`ensureUom`) is a plain select that resolves
      // via the shared query-chain result rather than `.returning()`.
      mockDb.__queryResult = [{ id: 'base-uom-1', tenantId: 'tenant-123', isBaseUnit: true }];
      mockDb.returning.mockResolvedValueOnce([{ id: 'test-uom-2', ...createData }]);
      await service['createUnitOfMeasure'](createData);

      expect(mockDb.insert).toHaveBeenCalledWith(schema.unitsOfMeasure);
      expect(mockDb.values).toHaveBeenCalledWith(expect.objectContaining(createData));
    });
  });

  describe('Warehouses', () => {
    it('should create a warehouse', async () => {
      const createData = {
        tenantId: 'tenant-123',
        name: 'Main Warehouse',
        code: 'WH-001',
      };

      mockDb.returning.mockResolvedValueOnce([{ id: 'test-wh-1', ...createData }]);
      await service['createWarehouse'](createData);

      expect(mockDb.insert).toHaveBeenCalledWith(schema.warehouses);
      expect(mockDb.values).toHaveBeenCalledWith(expect.objectContaining(createData));
    });
  });

  describe('Suppliers', () => {
    it('should create a supplier', async () => {
      const createData = {
        tenantId: 'tenant-123',
        name: 'ABC Supplies',
        code: 'ABC-001',
        contactEmail: 'contact@abcsupplies.com',
        phone: '+1234567890',
      };

      mockDb.returning.mockResolvedValueOnce([{ id: 'test-sup-1', ...createData }]);
      await service['createSupplier'](createData);

      expect(mockDb.insert).toHaveBeenCalledWith(schema.suppliers);
      // The service's public `phone` field maps to the `contactPhone` column
      // on the `suppliers` table (there is no `phone` column in the schema).
      expect(mockDb.values).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: createData.tenantId,
          name: createData.name,
          code: createData.code,
          contactEmail: createData.contactEmail,
          contactPhone: createData.phone,
        })
      );
    });
  });

  describe('Inventory Products', () => {
    it('should create a new inventory product', async () => {
      const createData = {
        tenantId: 'tenant-123',
        name: 'Olive Oil',
        sku: 'OO-001',
        barcode: '1234567890123',
        category: 'Cooking',
        description: 'Extra virgin olive oil',
        purchasePriceMinor: 59900,
        defaultCostMinor: 49900,
        reorderLevel: 10,
        unitOfMeasureId: 'uom-123',
        isActive: true,
        isPerishable: false,
        isTracked: true,
      };

      // ensureUom's tenant-scoped lookup resolves via the shared query-chain result.
      mockDb.__queryResult = [{ id: 'uom-123', tenantId: 'tenant-123' }];
      mockDb.returning.mockResolvedValueOnce([{ id: 'test-prod-1', ...createData }]);
      await service['createInventoryProduct'](createData);

      expect(mockDb.insert).toHaveBeenCalledWith(schema.inventoryProducts);
      // `reorderLevel` is a `numeric` column — Drizzle round-trips these as
      // strings, so the service stringifies the incoming number.
      expect(mockDb.values).toHaveBeenCalledWith(
        expect.objectContaining({
          ...createData,
          reorderLevel: String(createData.reorderLevel),
        })
      );
    });

    it('should update an inventory product', async () => {
      const updateData = {
        id: 'product-123',
        tenantId: 'tenant-123',
        data: {
          name: 'Olive Oil Updated',
          reorderLevel: 15,
        },
      };

      mockDb.returning.mockResolvedValueOnce([{ id: 'product-123', ...updateData.data }]);
      await service['updateInventoryProduct'](updateData.id, updateData.tenantId, updateData.data);

      expect(mockDb.update).toHaveBeenCalledWith(schema.inventoryProducts);
      expect(mockDb.set).toHaveBeenCalledWith({
        ...updateData.data,
        reorderLevel: String(updateData.data.reorderLevel),
      });
    });
  });

  describe('Inventory Levels', () => {
    it('should set opening balance', async () => {
      const setBalanceData = {
        inventoryProductId: 'product-123',
        tenantId: 'tenant-123',
        data: {
          warehouseId: 'warehouse-123',
          quantityOnHand: 100,
          costMinor: 49900,
        },
      };

      // setOpeningBalance first looks up the inventory product via a plain
      // select (resolved through the shared query-chain result), then
      // inserts the opening balance row.
      mockDb.__queryResult = [
        { id: 'product-123', tenantId: 'tenant-123', defaultCostMinor: 39900 },
      ];
      mockDb.returning.mockResolvedValueOnce([
        { id: setBalanceData.inventoryProductId, ...setBalanceData.data },
      ]);
      await service['setOpeningBalance'](
        setBalanceData.inventoryProductId,
        setBalanceData.tenantId,
        setBalanceData.data
      );

      expect(mockDb.insert).toHaveBeenCalledWith(schema.inventoryLevels);
      // `quantityOnHand` is a `numeric` column — Drizzle round-trips these as
      // strings, and `quantityReserved`/`averageCostMinor`/`lastMovementAt`
      // are the real schema columns (there is no `reservedQuantity`,
      // `unitCostMinor`, or `lastUpdated` column on `inventory_levels`).
      expect(mockDb.values).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: setBalanceData.tenantId,
          inventoryProductId: setBalanceData.inventoryProductId,
          warehouseId: setBalanceData.data.warehouseId,
          quantityOnHand: String(setBalanceData.data.quantityOnHand),
          quantityReserved: '0',
          averageCostMinor: setBalanceData.data.costMinor,
        })
      );
    });
  });

  describe('Inventory Movements', () => {
    it('should apply every movement type as an atomic quantity_on_hand delta, not just record the movement', async () => {
      // Regression test: inventory_levels.quantity_on_hand used to only be
      // written once by setOpeningBalance() and never touched again by
      // adjustment/wastage/transfer/receipt/count — the reorder report and
      // any low-stock detection would silently work off stale numbers
      // forever. Every movement path must now upsert inventory_levels via
      // an ON CONFLICT DO UPDATE with an SQL-side increment (not a
      // read-modify-write), inside the same transaction as the movement.
      mockDb.__queryResult = [
        { id: 'product-123', tenantId: 'tenant-123', defaultCostMinor: 4990 },
      ];
      mockDb.returning.mockResolvedValue([{ id: 'mov-1' }]);

      await service['recordAdjustment']({
        tenantId: 'tenant-123',
        inventoryProductId: 'product-123',
        warehouseId: 'warehouse-123',
        quantityDelta: 10,
        reason: 'test',
      });

      expect(mockDb.transaction).toHaveBeenCalled();
      expect(mockDb.insert).toHaveBeenCalledWith(schema.inventoryLevels);
      expect(mockDb.onConflictDoUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          target: [schema.inventoryLevels.warehouseId, schema.inventoryLevels.inventoryProductId],
          set: expect.objectContaining({ quantityOnHand: expect.anything() }),
        })
      );
    });

    it('should apply a transfer as two opposite quantity_on_hand deltas (one per warehouse)', async () => {
      mockDb.__queryResult = [
        { id: 'product-123', tenantId: 'tenant-123', defaultCostMinor: 4990 },
      ];
      mockDb.returning.mockResolvedValue([
        { id: 'mov-a', type: 'transfer_out' },
        { id: 'mov-b', type: 'transfer_in' },
      ]);

      await service['recordTransfer']({
        tenantId: 'tenant-123',
        inventoryProductId: 'product-123',
        quantity: 8,
        fromWarehouseId: 'warehouse-a',
        toWarehouseId: 'warehouse-b',
      });

      const levelInsertCalls = mockDb.values.mock.calls
        .map((call: any[]) => call[0])
        .filter((v: any) => v && typeof v === 'object' && 'quantityOnHand' in v);
      expect(levelInsertCalls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ warehouseId: 'warehouse-a', quantityOnHand: String(-8) }),
          expect.objectContaining({ warehouseId: 'warehouse-b', quantityOnHand: String(8) }),
        ])
      );
    });

    it('should record a positive adjustment as adjustment_in', async () => {
      const adjustmentData = {
        tenantId: 'tenant-123',
        inventoryProductId: 'product-123',
        warehouseId: 'warehouse-123',
        quantityDelta: 10,
        reason: 'Adjustment reason',
      };

      mockDb.__queryResult = [
        { id: 'product-123', tenantId: 'tenant-123', defaultCostMinor: 4990 },
      ];
      mockDb.returning
        .mockResolvedValueOnce([{ id: 'mov-123', ...adjustmentData }])
        .mockResolvedValue([{ quantityOnHand: '10' }]);
      await service['recordAdjustment'](adjustmentData);

      expect(mockDb.insert).toHaveBeenCalledWith(schema.inventoryMovements);
      // `type` must be a real `inventory_movement_type` enum value
      // ('adjustment' is not one); `quantity` (numeric, signed) and `note`
      // are the real schema columns — there is no `quantityDelta` or
      // `reason` column on `inventory_movements`.
      expect(mockDb.values).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: adjustmentData.tenantId,
          inventoryProductId: adjustmentData.inventoryProductId,
          warehouseId: adjustmentData.warehouseId,
          type: 'adjustment_in',
          quantity: String(adjustmentData.quantityDelta),
          note: adjustmentData.reason,
        })
      );
    });

    it('should record a negative adjustment as adjustment_out', async () => {
      const adjustmentData = {
        tenantId: 'tenant-123',
        inventoryProductId: 'product-123',
        warehouseId: 'warehouse-123',
        quantityDelta: -4,
        reason: 'Correction',
      };

      mockDb.__queryResult = [
        { id: 'product-123', tenantId: 'tenant-123', defaultCostMinor: 4990 },
      ];
      mockDb.returning
        .mockResolvedValueOnce([{ id: 'mov-125', ...adjustmentData }])
        .mockResolvedValue([{ quantityOnHand: '10' }]);
      await service['recordAdjustment'](adjustmentData);

      expect(mockDb.values).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'adjustment_out',
          quantity: String(adjustmentData.quantityDelta),
        })
      );
    });

    it('should record a wastage event', async () => {
      const wastageData = {
        tenantId: 'tenant-123',
        inventoryProductId: 'product-123',
        warehouseId: 'warehouse-123',
        quantityWasted: 5,
        reason: 'Spoilage',
      };

      mockDb.__queryResult = [
        { id: 'product-123', tenantId: 'tenant-123', defaultCostMinor: 4990 },
      ];
      mockDb.returning
        .mockResolvedValueOnce([{ id: 'mov-124', ...wastageData }])
        .mockResolvedValue([{ quantityOnHand: '10' }]);
      await service['recordWastage'](wastageData);

      expect(mockDb.insert).toHaveBeenCalledWith(schema.inventoryMovements);
      // The service records wastage as a negative `quantity` (numeric
      // string), and the reason goes in `note` — there is no
      // `quantityDelta`/`reason` column on `inventory_movements`.
      expect(mockDb.values).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: wastageData.tenantId,
          inventoryProductId: wastageData.inventoryProductId,
          warehouseId: wastageData.warehouseId,
          type: 'wastage',
          quantity: String(-wastageData.quantityWasted),
          note: wastageData.reason,
        })
      );
    });

    it('should record a transfer as a pair of transfer_out/transfer_in movements', async () => {
      const transferData = {
        tenantId: 'tenant-123',
        inventoryProductId: 'product-123',
        quantity: 8,
        fromWarehouseId: 'warehouse-a',
        toWarehouseId: 'warehouse-b',
      };

      mockDb.__queryResult = [
        { id: 'product-123', tenantId: 'tenant-123', defaultCostMinor: 4990 },
      ];
      mockDb.returning
        .mockResolvedValueOnce([
          { id: 'mov-126', type: 'transfer_out' },
          { id: 'mov-127', type: 'transfer_in' },
        ])
        .mockResolvedValue([{ quantityOnHand: '10' }]);
      const result = await service['recordTransfer'](transferData);

      expect(mockDb.insert).toHaveBeenCalledWith(schema.inventoryMovements);
      // `type: 'transfer'` is not a valid inventory_movement_type — a
      // transfer must be recorded as a transfer_out row at the source
      // warehouse and a transfer_in row at the destination warehouse.
      expect(mockDb.values).toHaveBeenCalledWith([
        expect.objectContaining({
          warehouseId: transferData.fromWarehouseId,
          type: 'transfer_out',
          quantity: String(-transferData.quantity),
        }),
        expect.objectContaining({
          warehouseId: transferData.toWarehouseId,
          type: 'transfer_in',
          quantity: String(transferData.quantity),
        }),
      ]);
      expect(result).toHaveLength(2);
    });
  });

  describe('Stock threshold notifications (Phase 6 producer)', () => {
    // These tests drive recordAdjustment repeatedly and control exactly what
    // each `.returning()` call resolves to (queued in call order): the
    // movement insert's `.returning()` first, then applyLevelDelta's
    // upsert `.returning()` (which is what the service reads back as the
    // resulting quantityOnHand). `mockDb.__queryResult` is static across a
    // test, so the product lookup (which carries reorderLevel) is set once.
    const TENANT = 'tenant-123';
    const PRODUCT = 'product-123';
    const WAREHOUSE = 'warehouse-123';

    function queueAdjustmentReturns(newQuantityOnHand: number) {
      mockDb.returning
        .mockResolvedValueOnce([{ id: 'mov-x' }]) // movement insert
        .mockResolvedValueOnce([{ quantityOnHand: String(newQuantityOnHand) }]); // applyLevelDelta upsert
    }

    beforeEach(() => {
      mockDb.__queryResult = [
        { id: PRODUCT, tenantId: TENANT, defaultCostMinor: 4990, reorderLevel: '10' },
      ];
    });

    it('fires inventory.low_stock exactly on the crossing, not on repeated calls that stay below the threshold, then fires a recovered:true event when it rises back above', async () => {
      // 15 -> 7: crosses below reorderLevel(10) => fires low_stock.
      queueAdjustmentReturns(7);
      await service['recordAdjustment']({
        tenantId: TENANT,
        inventoryProductId: PRODUCT,
        warehouseId: WAREHOUSE,
        quantityDelta: -8,
        reason: 'test',
      });

      expect(mockNotifications.raiseEvent).toHaveBeenCalledTimes(1);
      expect(mockNotifications.raiseEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: TENANT,
          eventType: 'inventory.low_stock',
          dedupKey: `inventory.low_stock:${PRODUCT}:${WAREHOUSE}`,
          recovered: false,
          payload: expect.objectContaining({
            inventoryProductId: PRODUCT,
            warehouseId: WAREHOUSE,
            quantityOnHand: 7,
            reorderLevel: 10,
          }),
        })
      );
      mockNotifications.raiseEvent.mockClear();

      // 7 -> 6: still below reorderLevel(10) — no new crossing, must NOT re-fire.
      queueAdjustmentReturns(6);
      await service['recordAdjustment']({
        tenantId: TENANT,
        inventoryProductId: PRODUCT,
        warehouseId: WAREHOUSE,
        quantityDelta: -1,
        reason: 'test',
      });
      expect(mockNotifications.raiseEvent).not.toHaveBeenCalled();

      // 6 -> 11: crosses back above reorderLevel(10) — must fire a recovered:true
      // event using the SAME dedupKey as the original alert.
      queueAdjustmentReturns(11);
      await service['recordAdjustment']({
        tenantId: TENANT,
        inventoryProductId: PRODUCT,
        warehouseId: WAREHOUSE,
        quantityDelta: 5,
        reason: 'test',
      });
      expect(mockNotifications.raiseEvent).toHaveBeenCalledTimes(1);
      expect(mockNotifications.raiseEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'inventory.low_stock',
          dedupKey: `inventory.low_stock:${PRODUCT}:${WAREHOUSE}`,
          recovered: true,
        })
      );
    });

    it('fires inventory.out_of_stock and inventory.negative_stock together when a single delta crosses both thresholds at once', async () => {
      // 5 -> -3 in one wastage write crosses low_stock (already active, no-op),
      // out_of_stock, AND negative_stock together.
      queueAdjustmentReturns(-3);
      await service['recordAdjustment']({
        tenantId: TENANT,
        inventoryProductId: PRODUCT,
        warehouseId: WAREHOUSE,
        quantityDelta: -8,
        reason: 'test',
      });

      const eventTypes = mockNotifications.raiseEvent.mock.calls.map((c: any[]) => c[0].eventType);
      expect(eventTypes).toEqual(
        expect.arrayContaining(['inventory.out_of_stock', 'inventory.negative_stock'])
      );
      // 5 was already < reorderLevel(10), so low_stock was already active — must NOT re-fire.
      expect(eventTypes).not.toContain('inventory.low_stock');

      const negEvent = mockNotifications.raiseEvent.mock.calls.find(
        (c: any[]) => c[0].eventType === 'inventory.negative_stock'
      )[0];
      expect(negEvent.dedupKey).toBe(`inventory.negative_stock:${PRODUCT}:${WAREHOUSE}`);
      expect(negEvent.recovered).toBe(false);
    });

    it('recovers inventory.negative_stock but not inventory.out_of_stock when quantity rises from negative back to exactly zero', async () => {
      // -3 -> 0: negative_stock recovers (q < 0 no longer true), out_of_stock
      // stays active (q <= 0 is still true at exactly 0).
      queueAdjustmentReturns(0);
      await service['recordAdjustment']({
        tenantId: TENANT,
        inventoryProductId: PRODUCT,
        warehouseId: WAREHOUSE,
        quantityDelta: 3,
        reason: 'test',
      });

      const calls = mockNotifications.raiseEvent.mock.calls.map((c: any[]) => c[0]);
      const negative = calls.find((e: any) => e.eventType === 'inventory.negative_stock');
      expect(negative).toMatchObject({
        recovered: true,
        dedupKey: `inventory.negative_stock:${PRODUCT}:${WAREHOUSE}`,
      });
      expect(calls.some((e: any) => e.eventType === 'inventory.out_of_stock')).toBe(false);
    });

    it('does not let a notification-pipeline failure break the inventory movement that already committed', async () => {
      mockNotifications.raiseEvent.mockRejectedValueOnce(new Error('queue down'));
      queueAdjustmentReturns(7); // crosses low_stock, so raiseEvent WILL be invoked and reject
      await expect(
        service['recordAdjustment']({
          tenantId: TENANT,
          inventoryProductId: PRODUCT,
          warehouseId: WAREHOUSE,
          quantityDelta: -8,
          reason: 'test',
        })
      ).resolves.toBeDefined();
    });
  });

  describe('Procurement notifications (Phase 6 producer)', () => {
    const TENANT = 'tenant-123';
    const PO = 'po-123';
    const WAREHOUSE = 'warehouse-123';
    const LOCATION = 'location-123';

    const ORDER_ROW = {
      id: PO,
      tenantId: TENANT,
      locationId: LOCATION,
      warehouseId: WAREHOUSE,
      supplierId: 'supplier-123',
      orderNumber: 42,
      expectedDeliveryDate: null,
    };

    describe('submitPurchaseOrder', () => {
      it('fires procurement.po_awaiting_receipt on the draft -> submitted crossing with the {eventType}:{entityId} dedupKey', async () => {
        mockDb.__queryResult = [{ status: 'draft' }]; // prior-status read
        mockDb.returning.mockResolvedValueOnce([{ ...ORDER_ROW, status: 'submitted' }]);

        await service['submitPurchaseOrder'](PO, TENANT);

        expect(mockNotifications.raiseEvent).toHaveBeenCalledTimes(1);
        expect(mockNotifications.raiseEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            tenantId: TENANT,
            eventType: 'procurement.po_awaiting_receipt',
            dedupKey: `procurement.po_awaiting_receipt:${PO}`,
            locationId: LOCATION,
            payload: expect.objectContaining({
              purchaseOrderId: PO,
              orderNumber: 42,
              supplierId: 'supplier-123',
              warehouseId: WAREHOUSE,
            }),
          })
        );
      });

      it('refuses a re-submit with 409 and fires nothing: only a draft can be claimed', async () => {
        // The conditional UPDATE matches no row; the follow-up read names the blocking status.
        mockDb.__queryResult = [{ status: 'submitted' }];
        mockDb.returning.mockResolvedValueOnce([]);

        await expect(service['submitPurchaseOrder'](PO, TENANT)).rejects.toBeInstanceOf(
          ConflictException
        );
        expect(mockNotifications.raiseEvent).not.toHaveBeenCalled();
      });

      it('does not let a notification-pipeline failure break the submit that already committed', async () => {
        mockDb.__queryResult = [{ status: 'draft' }];
        mockDb.returning.mockResolvedValueOnce([{ ...ORDER_ROW, status: 'submitted' }]);
        mockNotifications.raiseEvent.mockRejectedValueOnce(new Error('queue down'));

        await expect(service['submitPurchaseOrder'](PO, TENANT)).resolves.toBeDefined();
      });
    });

    describe('receivePurchaseOrder', () => {
      // receivePurchaseOrder reads (in order, all off the shared thenable
      // chain): the order row, the PO lines, then the PO lines again after the
      // per-line receivedQuantity updates. `mockDb.__queryResult` is static per
      // test, so lines are shaped to already reflect the post-update state and
      // the order row is supplied via a one-shot `then` override below.
      function primeReceive(lines: any[]) {
        const queue: any[][] = [[{ ...ORDER_ROW, status: 'submitted' }], lines, lines];
        mockDb.then = (onFulfilled: any, onRejected: any) =>
          Promise.resolve(queue.shift() ?? lines).then(onFulfilled, onRejected);
      }

      it('fires procurement.partial_receipt (and does NOT recover po_awaiting_receipt) when the order is only partially received', async () => {
        primeReceive([
          {
            id: 'line-1',
            inventoryProductId: null,
            quantity: '10',
            receivedQuantity: '4',
            unitCostMinor: 100,
          },
          {
            id: 'line-2',
            inventoryProductId: null,
            quantity: '5',
            receivedQuantity: '5',
            unitCostMinor: 100,
          },
        ]);
        mockDb.returning.mockResolvedValue([{ ...ORDER_ROW, status: 'partially_received' }]);

        await service['receivePurchaseOrder'](PO, TENANT, {
          warehouseId: WAREHOUSE,
          receivedByLine: { 'line-1': 4 },
        });

        const calls = mockNotifications.raiseEvent.mock.calls.map((c: any[]) => c[0]);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({
          tenantId: TENANT,
          eventType: 'procurement.partial_receipt',
          dedupKey: `procurement.partial_receipt:${PO}`,
          locationId: LOCATION,
        });
        expect(calls[0].recovered).toBeUndefined();
        expect(calls[0].payload).toMatchObject({
          purchaseOrderId: PO,
          lineCount: 2,
          receivedLineCount: 1,
        });
      });

      it('fires procurement.receipt_completed AND recovers both po_awaiting_receipt and partial_receipt on the SAME dedupKeys when fully received', async () => {
        primeReceive([
          {
            id: 'line-1',
            inventoryProductId: null,
            quantity: '10',
            receivedQuantity: '10',
            unitCostMinor: 100,
          },
          {
            id: 'line-2',
            inventoryProductId: null,
            quantity: '5',
            receivedQuantity: '5',
            unitCostMinor: 100,
          },
        ]);
        mockDb.returning.mockResolvedValue([{ ...ORDER_ROW, status: 'received' }]);

        await service['receivePurchaseOrder'](PO, TENANT, {
          warehouseId: WAREHOUSE,
          receivedByLine: { 'line-1': 6 },
        });

        const calls = mockNotifications.raiseEvent.mock.calls.map((c: any[]) => c[0]);
        expect(calls.map((e: any) => e.eventType)).toEqual([
          'procurement.receipt_completed',
          'procurement.po_awaiting_receipt',
          'procurement.partial_receipt',
        ]);

        expect(calls[0]).toMatchObject({
          dedupKey: `procurement.receipt_completed:${PO}`,
          payload: expect.objectContaining({ lineCount: 2, receivedLineCount: 2 }),
        });
        expect(calls[0].recovered).toBeUndefined();

        // Recoveries MUST reuse the dedupKeys the original alerts were raised
        // under, otherwise §28 can't pair them back.
        expect(calls[1]).toMatchObject({
          dedupKey: `procurement.po_awaiting_receipt:${PO}`,
          recovered: true,
        });
        expect(calls[2]).toMatchObject({
          dedupKey: `procurement.partial_receipt:${PO}`,
          recovered: true,
        });
      });

      it('accepts a partially_received order (second receipt) and locks the row', async () => {
        const lines = [
          {
            id: 'line-1',
            inventoryProductId: null,
            quantity: '10',
            receivedQuantity: '10',
            unitCostMinor: 100,
          },
        ];
        const queue: any[][] = [[{ ...ORDER_ROW, status: 'partially_received' }], lines, lines];
        mockDb.then = (f: any, r: any) => Promise.resolve(queue.shift() ?? lines).then(f, r);
        mockDb.returning.mockResolvedValue([{ ...ORDER_ROW, status: 'received' }]);

        await service['receivePurchaseOrder'](PO, TENANT, {
          warehouseId: WAREHOUSE,
          receivedByLine: { 'line-1': 6 },
        });

        expect(mockDb.for).toHaveBeenCalledWith('update');
        // Predicate evaluation is proven against real SQL in po-receive-partial.postgres.spec.ts.
      });

      it.each(['received', 'cancelled', 'draft'])(
        'rejects receipt of a %s order with a clear Conflict',
        async (status) => {
          const queue: any[][] = [[], [{ status }]];
          mockDb.then = (f: any, r: any) => Promise.resolve(queue.shift() ?? []).then(f, r);
          await expect(
            service['receivePurchaseOrder'](PO, TENANT, {
              warehouseId: WAREHOUSE,
              receivedByLine: { 'line-1': 1 },
            })
          ).rejects.toThrow(/cannot be received in status/);
        }
      );

      it('does not let a notification-pipeline failure break the receipt that already committed', async () => {
        primeReceive([
          {
            id: 'line-1',
            inventoryProductId: null,
            quantity: '10',
            receivedQuantity: '4',
            unitCostMinor: 100,
          },
        ]);
        mockDb.returning.mockResolvedValue([{ ...ORDER_ROW, status: 'partially_received' }]);
        mockNotifications.raiseEvent.mockRejectedValueOnce(new Error('queue down'));

        await expect(
          service['receivePurchaseOrder'](PO, TENANT, {
            warehouseId: WAREHOUSE,
            receivedByLine: { 'line-1': 4 },
          })
        ).resolves.toBeDefined();
      });
    });
  });

  describe('Upsert Product Ingredients', () => {
    it('should upsert product ingredients', async () => {
      const upsertData = {
        tenantId: 'tenant-123',
        productId: 'product-123',
        ingredients: [{ ingredientId: 'ingredient-456', quantity: 250 }],
      };
      // The product is now resolved tenant-scoped before any write, so the recipe of
      // another tenant's product cannot be rewritten by guessing its id.
      mockDb.__queryResult = [{ id: 'product-123', tenantId: 'tenant-123' }];

      const result = await service['upsertProductIngredients'](upsertData);

      expect(mockDb.insert).toHaveBeenCalledWith(schema.productIngredients);
      // The `quantity` field maps to the schema's `quantityPerUnit` column,
      // and `ingredientId` maps to `inventoryProductId`.
      // `quantityPerUnit` is a `numeric` column — Drizzle round-trips these
      // as strings.
      expect(mockDb.values).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: upsertData.tenantId,
          productId: upsertData.productId,
          inventoryProductId: upsertData.ingredients[0].ingredientId,
          quantityPerUnit: String(upsertData.ingredients[0].quantity),
        })
      );
      expect(mockDb.onConflictDoUpdate).toHaveBeenCalled();
      expect(result).toEqual({ success: true, updated: 1 });
    });
  });

  describe('Inventory Movements Query', () => {
    it('should fetch inventory movements with filters', async () => {
      const params = {
        tenantId: 'tenant-123',
        inventoryProductId: 'product-123',
      };

      mockDb.returning
        .mockResolvedValueOnce([{ id: 'mov-123', ...params }])
        .mockResolvedValue([{ quantityOnHand: '10' }]);
      const result = await service['inventoryMovements'](params.tenantId, {
        inventoryProductId: params.inventoryProductId,
      });

      expect(mockDb.select).toHaveBeenCalled();
      expect(mockDb.from).toHaveBeenCalledWith(expect.any(Object));
      expect(mockDb.where).toHaveBeenCalled();
      expect(result).toBeDefined();
    });
  });

  describe('postStockCount', () => {
    it("should apply each counted line's variance as a quantity_on_hand delta and record a count_correction movement", async () => {
      mockDb.returning
        .mockResolvedValueOnce([
          { id: 'count-1', tenantId: 'tenant-123', warehouseId: 'warehouse-123', status: 'posted' },
        ])
        .mockResolvedValue([{ quantityOnHand: '10' }]);
      mockDb.__queryResult = [
        {
          id: 'line-1',
          inventoryProductId: 'product-123',
          systemQuantity: '10',
          countedQuantity: '7',
        },
        {
          id: 'line-2',
          inventoryProductId: 'product-456',
          systemQuantity: '5',
          countedQuantity: '5',
        },
      ];

      await service['postStockCount']('count-1', 'tenant-123');

      expect(mockDb.transaction).toHaveBeenCalled();
      // line-2 has zero variance and must not generate a movement or level delta.
      expect(mockDb.values).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            inventoryProductId: 'product-123',
            warehouseId: 'warehouse-123',
            type: 'count_correction',
            quantity: String(-3),
          }),
        ])
      );
      const movementBatches = mockDb.values.mock.calls
        .map((call: any[]) => call[0])
        .filter((v: any) => Array.isArray(v) && v[0]?.type === 'count_correction');
      expect(movementBatches[0]).toHaveLength(1);

      const levelInsertCalls = mockDb.values.mock.calls
        .map((call: any[]) => call[0])
        .filter((v: any) => v && typeof v === 'object' && 'quantityOnHand' in v);
      expect(levelInsertCalls).toEqual([
        expect.objectContaining({ inventoryProductId: 'product-123', quantityOnHand: String(-3) }),
      ]);
    });
  });
});
