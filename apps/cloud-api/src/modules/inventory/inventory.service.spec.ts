import { Test, TestingModule } from '@nestjs/testing';
import { InventoryService } from './inventory.service';
import * as schema from '../../database/schema';

// Mock database implementation
const mockDatabase = () => {
  const mock: any = {
    insert: jest.fn(),
    update: jest.fn(),
    select: jest.fn(),
    from: jest.fn(() => mock),
    where: jest.fn(() => mock),
    and: jest.fn(() => mock),
    or: jest.fn(() => mock),
    orderBy: jest.fn(() => mock),
    limit: jest.fn(() => mock),
    offset: jest.fn(() => mock),
    values: jest.fn(() => mock),
    set: jest.fn(() => mock),
    returning: jest.fn(),
  };

  // Mock return values for common operations
  mock.insert.mockReturnValue(mock);
  mock.update.mockReturnValue(mock);
  mock.select.mockReturnValue(mock);
  mock.from.mockReturnValue(mock);
  mock.where.mockReturnValue(mock);
  mock.and.mockReturnValue(mock);
  mock.or.mockReturnValue(mock);
  mock.orderBy.mockReturnValue(mock);
  mock.limit.mockReturnValue(mock);
  mock.offset.mockReturnValue(mock);
  mock.values.mockReturnValue(mock);
  mock.set.mockReturnValue(mock);
  mock.returning.mockResolvedValue([]);

  return mock;
};

describe('InventoryService', () => {
  let service: InventoryService;
  let mockDb: any;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        { provide: 'DRIZZLE_DB', useFactory: mockDatabase },
      ],
    }).compile();

    service = module.get<InventoryService>(InventoryService);
    mockDb = module.get('DRIZZLE_DB');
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

      expect(mockDb.insert).toHaveBeenCalledWith(
        expect.any(Object),
        createData,
      );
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

      mockDb.returning.mockResolvedValueOnce([{ id: 'test-uom-2', ...createData }]);
      await service['createUnitOfMeasure'](createData);

      expect(mockDb.insert).toHaveBeenCalledWith(
        expect.any(Object),
        createData,
      );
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

      expect(mockDb.insert).toHaveBeenCalledWith(
        expect.any(Object),
        createData,
      );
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

      expect(mockDb.insert).toHaveBeenCalledWith(
        expect.any(Object),
        createData,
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

      mockDb.returning.mockResolvedValueOnce([{ id: 'test-prod-1', ...createData }]);
      await service['createInventoryProduct'](createData);

      expect(mockDb.insert).toHaveBeenCalledWith(
        expect.any(Object),
        createData,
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
      await service['updateInventoryProduct'](
        updateData.id,
        updateData.tenantId,
        updateData.data
      );

      expect(mockDb.update).toHaveBeenCalledWith(
        expect.any(Object),
        updateData.data,
      );
    });
  });

  describe('Inventory Levels', () => {
    it('should set opening balance', async () => {
      const setBalanceData = {
        inventoryProductId: 'product-123',
        tenantId: 'tenant-123',
        data: {
          quantityOnHand: 100,
          costMinor: 49900,
        },
      };

      mockDb.returning.mockResolvedValueOnce([{ id: setBalanceData.inventoryProductId, ...setBalanceData.data }]);
      await service['setOpeningBalance'](setBalanceData.inventoryProductId, setBalanceData.tenantId, setBalanceData.data);

      expect(mockDb.update).toHaveBeenCalledWith(
        expect.any(Object),
        setBalanceData.data,
      );
    });
  });

  describe('Inventory Movements', () => {
    it('should record an adjustment', async () => {
      const adjustmentData = {
        tenantId: 'tenant-123',
        inventoryProductId: 'product-123',
        quantityDelta: 10,
        reason: 'Adjustment reason',
      };

      mockDb.returning.mockResolvedValueOnce([{ id: 'mov-123', ...adjustmentData }]);
      await service['recordAdjustment'](adjustmentData);

      expect(mockDb.insert).toHaveBeenCalledWith(
        expect.any(Object),
        adjustmentData,
      );
    });

    it('should record a wastage event', async () => {
      const wastageData = {
        tenantId: 'tenant-123',
        inventoryProductId: 'product-123',
        quantityWasted: 5,
        reason: 'Spoilage',
      };

      mockDb.returning.mockResolvedValueOnce([{ id: 'mov-124', ...wastageData }]);
      await service['recordWastage'](wastageData);

      expect(mockDb.insert).toHaveBeenCalledWith(
        expect.any(Object),
        wastageData,
      );
    });
  });

  describe('Upsert Product Ingredients', () => {
    it('should upsert product ingredients', async () => {
      const upsertData = {
        tenantId: 'tenant-123',
        productId: 'product-123',
        ingredients: [
          { ingredientId: 'ingredient-456', quantity: 250 },
        ],
      };

      mockDb.returning.mockResolvedValueOnce([{ productId: upsertData.productId, ...upsertData.ingredients[0] }]);
      await service['upsertProductIngredients'](upsertData);

      expect(mockDb.insert).toHaveBeenCalledWith(
        expect.any(Object),
        upsertData.ingredients[0],
      );
    });
  });

  describe('Inventory Movements Query', () => {
    it('should fetch inventory movements with filters', async () => {
      const params = {
        tenantId: 'tenant-123',
        inventoryProductId: 'product-123',
      };

      mockDb.returning.mockResolvedValueOnce([{ id: 'mov-123', ...params }]);
      const result = await service['inventoryMovements'](params.tenantId, { inventoryProductId: params.inventoryProductId });

      expect(mockDb.select).toHaveBeenCalled();
      expect(mockDb.from).toHaveBeenCalledWith(expect.any(Object));
      expect(mockDb.where).toHaveBeenCalled();
      expect(result).toBeDefined();
    });
  });
});