/**
 * Re-exported inventory-related types for the admin web application.
 * These types mirror the backend DTO definitions and are kept in sync
 * to ensure type consistency between frontend and backend.
 */

 // Units of Measure
export { CreateUnitOfMeasureDto, UpdateUnitOfMeasureDto } from '@/cloud-api/src/modules/inventory/dto';

// Warehouses
export { CreateWarehouseDto, UpdateWarehouseDto } from '@/cloud-api/src/modules/inventory/dto';

// Suppliers
export { CreateSupplierDto, UpdateSupplierDto } from '@/cloud-api/src/modules/inventory/dto';

// Inventory Products
export {
  CreateInventoryProductDto,
  UpdateInventoryProductDto,
  InventoryProduct,
} from '@/cloud-api/src/modules/inventory/dto';

// Inventory Levels & Movements
export {
  SetOpeningBalanceDto,
  RecordAdjustmentDto,
  RecordWastageDto,
  RecordTransferDto,
} from '@/cloud-api/src/modules/inventory/dto';

// Purchase Orders
export {
  CreatePurchaseOrderDto,
  SubmitPurchaseOrderDto,
  ReceivePurchaseOrderDto,
  PurchaseOrder,
} from '@/cloud-api/src/modules/inventory/dto';

// Stock Receipts
export {
  CreateStockReceiptDto,
  PostStockReceiptDto,
} from '@/cloud-api/src/modules/inventory/dto';

// Stock Counts
export {
  CreateStockCountDto,
  SetStockCountLineDto,
} from '@/cloud-api/src/modules/inventory/dto';

// Reorder Report
export { ReorderReportItem } from '@/cloud-api/src/modules/inventory/dto';

// Generic API responses
export { InventoryProductListResponse } from '@/cloud-api/src/modules/inventory/dto';

/**
 * Utility types and hooks for inventory management
 */
export interface InventoryManagementHooks {
  useApiQuery<T>(key: string[], endpoint: string, options?: { enabled?: boolean }): any;
  useApiMutation<TData, TVariables>(endpoint: string, method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'): any;
  // All the specific hooks
  useUnitsOfMeasure: (tenantId: string, options?: { enabled?: boolean }) => any;
  useCreateUnitOfMeasure: () => any;
  useUpdateUnitOfMeasure: () => any;
  useWarehouses: (tenantId: string, options?: { enabled?: boolean }) => any;
  useCreateWarehouse: () => any;
  useUpdateWarehouse: () => any;
  useSuppliers: (tenantId: string, options?: { enabled?: boolean }) => any;
  useCreateSupplier: () => any;
  useUpdateSupplier: () => any;
  useInventoryProducts: (tenantId: string, params?: any, options?: { enabled?: boolean }) => any;
  useInventoryProduct: (id: string, options?: { enabled?: boolean }) => any;
  useCreateInventoryProduct: () => any;
  useUpdateInventoryProduct: () => any;
  useInventoryLevels: (tenantId: string, warehouseId: string, options?: { enabled?: boolean }) => any;
  useSetOpeningBalance: () => any;
  useRecordAdjustment: () => any;
  useRecordWastage: () => any;
  useRecordTransfer: () => any;
  useInventoryMovements: (tenantId: string, params?: any, options?: { enabled?: boolean }) => any;
  usePurchaseOrders: (tenantId: string, params?: any, options?: { enabled?: boolean }) => any;
  usePurchaseOrder: (id: string, options?: { enabled?: boolean }) => any;
  useCreatePurchaseOrder: () => any;
  useSubmitPurchaseOrder: () => any;
  useConfirmPurchaseOrder: () => any;
  useReceivePurchaseOrder: () => any;
  useCancelPurchaseOrder: () => any;
  useStockReceipts: (tenantId: string, params?: any, options?: { enabled?: boolean }) => any;
  useCreateStockReceipt: () => any;
  usePostStockReceipt: () => any;
  useStockCounts: (tenantId: string, params?: any, options?: { enabled?: boolean }) => any;
  useCreateStockCount: () => any;
  useSetStockCountLine: () => any;
  useCompleteStockCount: () => any;
  usePostStockCount: () => any;
  useReorderReport: (tenantId: string, warehouseId?: string, options?: { enabled?: boolean }) => any;
}