export interface Tenant {
  id: string;
  name: string;
  slug: string;
  plan: 'starter' | 'professional' | 'enterprise';
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Location {
  id: string;
  tenantId: string;
  name: string;
  address: string;
  city: string;
  postalCode: string;
  country: string;
  phone?: string;
  email?: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Item {
  id: string;
  tenantId: string;
  locationId?: string;
  name: string;
  description?: string;
  sku?: string;
  barcode?: string;
  categoryId?: string;
  price: number;
  cost?: number;
  taxRate: number;
  unit: string;
  isActive: boolean;
  isAvailable: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Category {
  id: string;
  tenantId: string;
  name: string;
  description?: string;
  parentId?: string;
  sortOrder: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Staff {
  id: string;
  tenantId: string;
  locationId?: string;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
  role: 'admin' | 'manager' | 'cashier' | 'waiter' | 'kitchen';
  permissions: string[];
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Order {
  id: string;
  tenantId: string;
  locationId: string;
  staffId: string;
  tableId?: string;
  items: OrderItem[];
  subtotal: number;
  taxAmount: number;
  discountAmount: number;
  total: number;
  status: 'pending' | 'confirmed' | 'preparing' | 'ready' | 'served' | 'paid' | 'cancelled';
  paymentStatus: 'pending' | 'partial' | 'paid' | 'refunded';
  paymentMethod?: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface OrderItem {
  id: string;
  orderId: string;
  itemId: string;
  name: string;
  quantity: number;
  unitPrice: number;
  taxRate: number;
  total: number;
  notes?: string;
  status: 'pending' | 'preparing' | 'ready' | 'served' | 'cancelled';
}

export interface PaginatedResponse<T> {
  data: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface ApiError {
  message: string;
  code?: string;
  details?: Record<string, unknown>;
}

export interface Entitlement {
  module: string;
  feature: string;
  enabled: boolean;
  limit?: number;
}

// ---------------------------------------------------------------------------
// Phase 4: Inventory & Procurement Types
// ---------------------------------------------------------------------------

export interface UnitOfMeasure {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  abbreviation: string;
  type: 'weight' | 'volume' | 'count' | 'length' | 'other';
  baseUnitId?: string | null;
  conversionFactorToBase?: string | number | null;
  isBaseUnit: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateUnitOfMeasureDto {
  tenantId: string;
  code: string;
  name: string;
  abbreviation: string;
  type?: 'weight' | 'volume' | 'count' | 'length' | 'other';
  baseUnitId?: string;
  conversionFactorToBase?: number;
  isBaseUnit?: boolean;
}

export interface UpdateUnitOfMeasureDto {
  name?: string;
  abbreviation?: string;
  conversionFactorToBase?: number;
  isBaseUnit?: boolean;
  isActive?: boolean;
}

export interface Warehouse {
  id: string;
  tenantId: string;
  locationId?: string | null;
  name: string;
  code: string;
  type: 'storage' | 'kitchen' | 'bar' | 'kiosk' | 'transfer' | 'other';
  address: Record<string, unknown>;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateWarehouseDto {
  tenantId: string;
  locationId?: string;
  name: string;
  code: string;
  type?: 'storage' | 'kitchen' | 'bar' | 'kiosk' | 'transfer' | 'other';
  address?: Record<string, unknown>;
}

export interface UpdateWarehouseDto {
  name?: string;
  type?: 'storage' | 'kitchen' | 'bar' | 'kiosk' | 'transfer' | 'other';
  address?: Record<string, unknown>;
  isActive?: boolean;
}

export interface Supplier {
  id: string;
  tenantId: string;
  name: string;
  code: string;
  contactName?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  address: Record<string, unknown>;
  taxId?: string | null;
  paymentTerms?: string | null;
  leadTimeDays?: number | null;
  isPreferred: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSupplierDto {
  tenantId: string;
  name: string;
  code: string;
  contactName?: string;
  contactEmail?: string;
  contactPhone?: string;
  address?: Record<string, unknown>;
  taxId?: string;
  paymentTerms?: string;
  leadTimeDays?: number;
  isPreferred?: boolean;
}

export interface UpdateSupplierDto {
  name?: string;
  contactName?: string;
  contactEmail?: string;
  contactPhone?: string;
  address?: Record<string, unknown>;
  taxId?: string;
  paymentTerms?: string;
  leadTimeDays?: number;
  isPreferred?: boolean;
  isActive?: boolean;
}

export interface InventoryProduct {
  id: string;
  tenantId: string;
  productId?: string | null;
  unitOfMeasureId: string;
  name: string;
  sku?: string | null;
  barcode?: string | null;
  category?: string | null;
  description?: string | null;
  purchasePriceMinor: number;
  defaultCostMinor: number;
  reorderLevel?: string | number | null;
  reorderQuantity?: string | number | null;
  isPerishable: boolean;
  isTracked: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  unitOfMeasure?: UnitOfMeasure;
  levels?: InventoryLevel[];
}

export interface CreateInventoryProductDto {
  tenantId: string;
  productId?: string;
  unitOfMeasureId: string;
  name: string;
  sku?: string;
  barcode?: string;
  category?: string;
  description?: string;
  purchasePriceMinor?: number;
  defaultCostMinor?: number;
  reorderLevel?: number;
  reorderQuantity?: number;
  isPerishable?: boolean;
  isTracked?: boolean;
}

export interface UpdateInventoryProductDto {
  productId?: string;
  unitOfMeasureId?: string;
  name?: string;
  barcode?: string;
  category?: string;
  description?: string;
  purchasePriceMinor?: number;
  defaultCostMinor?: number;
  reorderLevel?: number;
  reorderQuantity?: number;
  isPerishable?: boolean;
  isTracked?: boolean;
  isActive?: boolean;
}

export interface InventoryLevel {
  id: string;
  tenantId: string;
  warehouseId: string;
  inventoryProductId: string;
  quantityOnHand: string | number;
  quantityReserved: string | number;
  quantityIncoming: string | number;
  averageCostMinor: number;
  lastCountedAt?: string | null;
  lastMovementAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InventoryMovement {
  id: string;
  tenantId: string;
  inventoryProductId: string;
  warehouseId: string;
  type: string;
  quantity: string | number;
  unitCostMinor: number;
  batchRef?: string | null;
  referenceType?: string | null;
  referenceId?: string | null;
  fromWarehouseId?: string | null;
  toWarehouseId?: string | null;
  employeeId?: string | null;
  note?: string | null;
  occurredAt: string;
  createdAt: string;
}

export interface PurchaseOrder {
  id: string;
  tenantId: string;
  locationId?: string | null;
  supplierId?: string | null;
  warehouseId?: string | null;
  orderNumber: number;
  externalRef?: string | null;
  status: 'draft' | 'submitted' | 'confirmed' | 'partially_received' | 'received' | 'cancelled';
  currency: string;
  subtotalMinor: number;
  taxMinor: number;
  shippingMinor: number;
  totalMinor: number;
  expectedDeliveryDate?: string | null;
  orderedByEmployeeId?: string | null;
  receivedByEmployeeId?: string | null;
  note?: string | null;
  metadata: Record<string, unknown>;
  orderedAt?: string | null;
  receivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  lines?: PurchaseOrderLine[];
  supplier?: Supplier;
  warehouse?: Warehouse;
}

export interface PurchaseOrderLine {
  id: string;
  purchaseOrderId: string;
  inventoryProductId?: string | null;
  lineNumber: number;
  description?: string | null;
  quantity: string | number;
  receivedQuantity: string | number;
  unitCostMinor: number;
  taxRateBps: number;
  taxMinor: number;
  lineTotalMinor: number;
  createdAt: string;
  updatedAt: string;
  inventoryProduct?: InventoryProduct;
}

export interface CreatePurchaseOrderDto {
  tenantId: string;
  locationId?: string;
  supplierId?: string;
  warehouseId?: string;
  externalRef?: string;
  currency?: string;
  shippingMinor?: number;
  expectedDeliveryDate?: string;
  orderedByEmployeeId?: string;
  note?: string;
  lines: CreatePurchaseOrderLineDto[];
}

export interface CreatePurchaseOrderLineDto {
  inventoryProductId?: string;
  description?: string;
  quantity: number;
  unitCostMinor: number;
  taxRateBps?: number;
}

export interface SubmitPurchaseOrderDto {
  expectedDeliveryDate?: string;
}

export interface ReceivePurchaseOrderDto {
  warehouseId: string;
  receivedByLine: Record<string, number>;
  note?: string;
}

export interface StockReceipt {
  id: string;
  tenantId: string;
  purchaseOrderId?: string | null;
  supplierId?: string | null;
  warehouseId: string;
  receiptNumber: number;
  status: 'draft' | 'received' | 'posted' | 'cancelled';
  currency: string;
  totalMinor: number;
  receivedByEmployeeId?: string | null;
  note?: string | null;
  receivedAt?: string | null;
  postedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  lines?: StockReceiptLine[];
}

export interface StockReceiptLine {
  id: string;
  stockReceiptId: string;
  inventoryProductId?: string | null;
  purchaseOrderLineId?: string | null;
  quantity: string | number;
  unitCostMinor: number;
  lineTotalMinor: number;
  batchRef?: string | null;
  expiryDate?: string | null;
  createdAt: string;
  inventoryProduct?: InventoryProduct;
}

export interface CreateStockReceiptDto {
  tenantId: string;
  purchaseOrderId?: string;
  supplierId?: string;
  warehouseId: string;
  currency?: string;
  receivedByEmployeeId?: string;
  note?: string;
  lines: CreateStockReceiptLineDto[];
}

export interface CreateStockReceiptLineDto {
  inventoryProductId?: string;
  purchaseOrderLineId?: string;
  quantity: number;
  unitCostMinor: number;
  batchRef?: string;
  expiryDate?: string;
}

export interface StockCount {
  id: string;
  tenantId: string;
  warehouseId: string;
  status: 'draft' | 'in_progress' | 'completed' | 'posted' | 'cancelled';
  countedByEmployeeId?: string | null;
  note?: string | null;
  countedAt?: string | null;
  completedAt?: string | null;
  postedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  lines?: StockCountLine[];
}

export interface StockCountLine {
  id: string;
  stockCountId: string;
  inventoryProductId: string;
  systemQuantity: string | number;
  countedQuantity?: string | number | null;
  variance?: string | number | null;
  note?: string | null;
  createdAt: string;
  updatedAt: string;
  inventoryProduct?: InventoryProduct;
}

export interface CreateStockCountDto {
  tenantId: string;
  warehouseId: string;
  countedByEmployeeId?: string;
  note?: string;
}

export interface SetStockCountLineDto {
  inventoryProductId: string;
  countedQuantity: number;
  note?: string;
}

export interface ReorderReportItem {
  inventoryProductId: string;
  name: string;
  sku?: string | null;
  warehouseId: string;
  onHand: number;
  reorderLevel: number;
  reorderQuantity?: number | null;
  needsReorder: boolean;
}

export interface SetOpeningBalanceDto {
  warehouseId: string;
  quantity: number;
  unitCostMinor?: number;
  note?: string;
}

export interface RecordAdjustmentDto {
  tenantId: string;
  inventoryProductId: string;
  warehouseId: string;
  quantity: number;
  unitCostMinor?: number;
  batchRef?: string;
  note?: string;
}

export interface RecordWastageDto {
  tenantId: string;
  inventoryProductId: string;
  warehouseId: string;
  quantity: number;
  unitCostMinor?: number;
  reason?: string;
}

export interface RecordTransferDto {
  tenantId: string;
  inventoryProductId: string;
  fromWarehouseId: string;
  toWarehouseId: string;
  quantity: number;
  note?: string;
}

export interface UpsertProductIngredientsDto {
  tenantId: string;
  productId: string;
  ingredients: ProductIngredientDto[];
}

export interface ProductIngredientDto {
  inventoryProductId: string;
  quantityPerUnit: number;
  unitOfMeasureId?: string;
  isWasteable?: boolean;
  displayOrder?: number;
}

// ---------------------------------------------------------------------------
// Analytics / Reports
// ---------------------------------------------------------------------------

export interface AnalyticsReportParams {
  // locationId is required by the cloud-api contract (@IsUUID(), not optional).
  locationId: string;
  from?: string;
  to?: string;
}

export interface DailySalesReportRow {
  businessDate: string;
  orderCount: number;
  grossRevenueMinor: number;
  taxMinor: number;
  discountMinor: number;
  tipMinor: number;
}

export interface ItemSalesReportRow {
  productId: string | null;
  productName: string;
  quantitySold: number;
  revenueMinor: number;
}

export interface EmployeeSalesReportRow {
  employeeId: string | null;
  employeeName: string | null;
  transactionCount: number;
  totalCapturedMinor: number;
}

export interface AnalyticsReportEnvelope<T> {
  locationId: string;
  from: string | null;
  to: string | null;
  rows: T[];
  marginNote?: string;
}

export type AnalyticsReportType = 'daily' | 'by-item' | 'by-employee';