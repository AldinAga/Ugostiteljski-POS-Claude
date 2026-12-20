// Mirrors `schema.categories` as returned by GET /catalog/categories.
export interface Category {
  id: string;
  tenantId: string;
  parentId: string | null;
  name: string;
  code: string;
  description: string | null;
  displayOrder: number;
  color: string | null;
  icon: string | null;
  imageUrl: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

// POST /catalog/categories — `catalog.manage`.
export interface CreateCategoryDto {
  code: string;
  name: string;
  parentId?: string;
  description?: string;
  displayOrder?: number;
  color?: string;
  icon?: string;
  imageUrl?: string;
}

// PATCH /catalog/categories/:id — `catalog.manage`.
export interface UpdateCategoryDto {
  name?: string;
  parentId?: string;
  description?: string;
  displayOrder?: number;
  color?: string;
  icon?: string;
  imageUrl?: string;
  isActive?: boolean;
}

// Mirrors `schema.products` as returned by GET /catalog/products.
export interface Product {
  id: string;
  tenantId: string;
  categoryId: string | null;
  taxProfileId: string | null;
  sku: string | null;
  barcode: string | null;
  name: string;
  description: string | null;
  status: string;
  basePriceMinor: number;
  currency: string;
  isSoldByWeight: boolean;
  kitchenStation: string | null;
  refundDisposition?: RefundDisposition;
  preparationMinutes: number | null;
  allergens: string[];
  tags: string[];
  imageUrl: string | null;
  displayOrder: number;
  metadata: Record<string, unknown>;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

// POST /catalog/products — `catalog.manage`.
// Per-product refund outcome (cogs-average-cost-design.md, decision 3). Optional until the backend ships.
export type RefundDisposition = 'written_off' | 'restocked';

export interface CreateProductDto {
  categoryId?: string;
  taxProfileId?: string;
  sku?: string;
  barcode?: string;
  name: string;
  description?: string;
  basePriceMinor: number;
  currency?: string;
  isSoldByWeight?: boolean;
  kitchenStation?: string;
  refundDisposition?: RefundDisposition;
  preparationMinutes?: number;
  allergens?: string[];
  tags?: string[];
  imageUrl?: string;
  displayOrder?: number;
}

// PUT /catalog/products/:id — `catalog.manage`.
export interface UpdateProductDto {
  name?: string;
  description?: string;
  basePriceMinor?: number;
  categoryId?: string;
  taxProfileId?: string;
  isSoldByWeight?: boolean;
  kitchenStation?: string;
  refundDisposition?: RefundDisposition;
  preparationMinutes?: number;
  allergens?: string[];
  tags?: string[];
  imageUrl?: string;
  displayOrder?: number;
  isActive?: boolean;
}

export interface ProductListResponse {
  data: Product[];
  meta: { page: number; limit: number; total: number };
}

// Mirrors DeliverySettingsView from GET/PUT /delivery/settings — secrets are write-only,
// never returned; hasApiKey/hasWebhookSecret just say whether one is currently stored.
export interface DeliverySettings {
  id: string;
  locationId: string;
  platform: 'wolt' | 'glovo';
  enabled: boolean;
  externalVenueId: string | null;
  hasApiKey: boolean;
  hasWebhookSecret: boolean;
  updatedAt: string;
}

// PUT /delivery/settings — `settings.manage`. Omit apiKey/webhookSecret to leave them
// unchanged; pass an empty string to clear a previously-saved one.
export interface UpsertDeliverySettingsDto {
  locationId: string;
  platform: 'wolt' | 'glovo';
  enabled?: boolean;
  externalVenueId?: string;
  apiKey?: string;
  webhookSecret?: string;
}

// Mirrors `schema.tenants` as returned by GET /tenants/:id.
export interface Tenant {
  id: string;
  name: string;
  slug: string;
  branding: Record<string, unknown>;
  status: 'active' | 'suspended';
  createdAt: string;
  updatedAt: string;
}

// PUT /tenants/:id (UpdateTenantDto) — `settings.manage`.
export interface UpdateTenantDto {
  name?: string;
  branding?: Record<string, unknown>;
  status?: 'active' | 'suspended';
}

export type LocationType =
  'restaurant' | 'cafe' | 'bar' | 'bakery' | 'food_truck' | 'catering' | 'other';

// Mirrors `schema.locations` as returned by GET /locations?tenantId=...
export interface Location {
  id: string;
  tenantId: string;
  legalEntityId: string;
  name: string;
  code: string;
  type: LocationType;
  address: Record<string, unknown>;
  timezone: string;
  currency: string;
  language: string;
  settings: Record<string, unknown>;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

// POST /locations (CreateLocationDto) — `settings.manage`. `legalEntityId` is
// a required UUID, so the form must pick one from GET /legal-entities.
export interface CreateLocationDto {
  // No tenantId: the server reads it from the authenticated request, never
  // the body.
  legalEntityId: string;
  name: string;
  code: string;
  type?: LocationType;
  address?: Record<string, unknown>;
  timezone?: string;
  currency?: string;
  language?: string;
  settings?: Record<string, unknown>;
}

// PUT /locations/:id (UpdateLocationDto) — note: no `tenantId`/`legalEntityId`.
export interface UpdateLocationDto {
  name?: string;
  code?: string;
  type?: LocationType;
  address?: Record<string, unknown>;
  timezone?: string;
  currency?: string;
  language?: string;
  settings?: Record<string, unknown>;
  isActive?: boolean;
}

// Mirrors `schema.legalEntities` as returned by GET /legal-entities?tenantId=...
export interface LegalEntity {
  id: string;
  tenantId: string;
  name: string;
  type: string;
  taxId?: string | null;
  registrationNumber?: string | null;
  isDefault: boolean;
}

// ---------------------------------------------------------------------------
// Identity: employees & roles (cloud-api EmployeeController / RoleController)
// ---------------------------------------------------------------------------

// Mirrors `schema.employees` as returned by GET /employees. `pinHash` /
// `passwordHash` are selected server-side but never rendered here.
export interface Employee {
  id: string;
  tenantId: string;
  locationId?: string | null;
  userId?: string | null;
  email?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  phone?: string | null;
  employeeCode?: string | null;
  isActive: boolean;
  hiredAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

// POST /employees (CreateEmployeeDto). `tenantId` is overwritten server-side
// from the authenticated request, but the DTO still validates it as a UUID.
export interface CreateEmployeeDto {
  tenantId: string;
  locationId?: string;
  email?: string;
  firstName: string;
  lastName: string;
  phone?: string;
  employeeCode: string;
  /** POS terminal PIN — required by the DTO on create. */
  pin: string;
}

// PUT /employees/:id (UpdateEmployeeDto). There is no PIN/password field.
export interface UpdateEmployeeDto {
  email?: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  isActive?: boolean;
  locationId?: string;
}

// Mirrors `schema.roles` as returned by GET /roles.
export interface Role {
  id: string;
  tenantId: string;
  name: string;
  description?: string | null;
  isSystem: boolean;
  permissions: Record<string, boolean>;
  createdAt: string;
  updatedAt: string;
}

// GET /employees/:id/roles projection (EmployeeService.getRoles).
export interface EmployeeRole {
  roleId: string;
  roleName: string;
  isSystem: boolean;
}

// PATCH /modules/:moduleKey (SetTenantModuleLocalDisableDto) —
// `tenancy.modules.manage`. Returns the upserted tenant_module_settings row.
export interface SetTenantModuleLocalDisableDto {
  enabled: boolean;
  reason?: string;
}

export interface TenantModuleSetting {
  id: string;
  tenantId: string;
  moduleKey: string;
  enabled: boolean;
  setByActorType: string;
  setBy?: string | null;
  setAt: string;
  reason?: string | null;
}

// NOTE: legacy unused `Item`/`Category` placeholder types that lived here (matching no
// real cloud-api schema — the actual product entity is `Product`/`Category` above,
// mirroring `schema.products`/`schema.categories`) were removed as dead code.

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

// POST /inventory/stock-receipts has no line-item endpoint at all -- it inserts one header
// row (InventoryService.createStockReceipt) with no effect on inventoryLevels/movements, and
// /:id/post only flips its status flag. The `lines`/`currency`/`receivedByEmployeeId`/`note`
// fields this used to declare do not exist on the server; `totalMinor` (which the controller
// requires) was missing entirely. Real stock-in with an actual inventory effect goes through
// PATCH /inventory/purchase-orders/:id/receive (useReceivePurchaseOrder) instead.
export interface CreateStockReceiptDto {
  warehouseId: string;
  purchaseOrderId?: string;
  supplierId?: string;
  status?: string;
  totalMinor: number;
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
  stockCountId?: string;
  name?: string;
  sku?: string | null;
  inventoryProductId: string;
  systemQuantity: string | number;
  countedQuantity?: string | number | null;
  variance?: string | number | null;
  note?: string | null;
  createdAt?: string;
  updatedAt?: string;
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

// GET /inventory/stock-levels — unlike ReorderReportItem (pre-filtered to
// only items needing reorder), this covers every product, aggregated across
// warehouses unless warehouseId is passed. Backs the Lager dashboard.
export interface StockLevelItem {
  inventoryProductId: string;
  name: string;
  sku?: string | null;
  barcode?: string | null;
  category?: string | null;
  unitOfMeasureId: string;
  isActive: boolean;
  reorderLevel: string | number | null;
  onHand: string | number;
  averageCostMinor: string | number | null;
}

// Field names below match InventoryController's actual inline @Body() types exactly (see
// inventory.controller.ts) -- NOT the unrelated, unused apps/cloud-api inventory.dto.ts, and
// not the shape these three DTOs used to have here (quantity/unitCostMinor/note/tenantId),
// which never matched what the server actually reads and would have silently sent
// quantityDelta/quantityOnHand/reason as undefined. tenantId is deliberately absent: all three
// routes take it from the authenticated session (request.tenantId), never from the body.
export interface SetOpeningBalanceDto {
  warehouseId: string;
  quantityOnHand: number;
  costMinor?: number;
}

export interface RecordAdjustmentDto {
  inventoryProductId: string;
  warehouseId: string;
  quantityDelta: number;
  reason: string;
}

export interface RecordWastageDto {
  inventoryProductId: string;
  warehouseId: string;
  quantityWasted: number;
  reason: string;
}

export interface RecordTransferDto {
  inventoryProductId: string;
  fromWarehouseId: string;
  toWarehouseId: string;
  quantity: number;
}

// PUT /inventory/products/:id/ingredients. The wire shape is what
// InventoryController.upsertProductIngredients reads (an inline body type, not the
// UpsertProductIngredientsDto class in inventory.dto.ts, which names the fields
// differently and is not wired to the route). tenantId goes in the query string and the
// product id in the path, so neither belongs in the body.
export interface UpsertProductIngredientsDto {
  ingredients: ProductIngredientDto[];
}

export interface ProductIngredientDto {
  ingredientId: string;
  quantity: number;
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

/** GET /analytics/payments/by-method row (AnalyticsService.paymentsByMethod). */
export interface PaymentsByMethodRow {
  /** payment_method_type enum value: 'cash' | 'card' | ... — unknown keys stay raw. */
  methodType: string;
  paymentCount: number;
  amountMinor: number;
}

export interface AnalyticsReportEnvelope<T> {
  locationId: string;
  from: string | null;
  to: string | null;
  rows: T[];
  marginNote?: string;
}

// CSV export ključevi (/analytics/export/csv?report=) — sedam ukupno: tri
// postojeća sales + četiri nova cash/KDS. NE meša se sa `ReportTab` (UI tab
// ključevi) — 'cash'/'kds' NIKAD nisu export vrednosti. Margina/varijansa/rad
// nemaju CSV export (backend ga ne nudi za ta tri), pa nisu ovde.
export type AnalyticsReportType =
  | 'daily'
  | 'by-item'
  | 'by-employee'
  | 'cash-sessions'
  | 'cash-trend'
  | 'kds-performance'
  | 'kds-sla-breach';

/** UI tab state — odvojen od `AnalyticsReportType` (export ključevi). */
export type ReportTab =
  'daily' | 'by-item' | 'by-employee' | 'by-method' | 'cash' | 'kds' | 'margin' | 'cogs' | 'labor';

export interface MarginByItemRow {
  productId: string | null;
  productName: string;
  quantitySold: number;
  revenueMinor: number;
  cogsMinor: number | null;
  marginMinor: number | null;
  costUnknownReason?: 'no-recipe' | 'ingredient-without-cost';
  missingIngredients?: string[];
}

export interface MarginByItemEnvelope {
  locationId: string;
  from: string | null;
  to: string | null;
  rows: MarginByItemRow[];
  coverage: {
    itemsWithKnownCost: number;
    itemsWithUnknownCost: number;
    revenueWithKnownCostMinor: number;
    totalRevenueMinor: number;
  };
}

export interface PurchasePriceVarianceRow {
  inventoryProductId: string;
  inventoryProductName: string;
  receiptsCount: number;
  quantityReceived: number;
  standardCostMinor: number;
  actualCostMinor: number;
  varianceMinor: number;
  totalVarianceMinor: number;
}

export interface PurchasePriceVarianceEnvelope {
  locationId: string;
  from: string | null;
  to: string | null;
  rows: PurchasePriceVarianceRow[];
}

export interface LaborSummaryParams {
  from: string;
  to: string;
  locationId?: string;
  employeeId?: string;
}

export interface LaborSummaryRow {
  employeeId: string;
  employeeName: string;
  shiftsCount: number;
  workedMinutes: number;
  scheduledShiftsCount: number;
  lateMinutes: number;
  overtimeMinutes: number;
  laborCostMinor: number | null;
}

export interface LaborSummaryEnvelope {
  rows: LaborSummaryRow[];
  coverage: {
    employeesWithKnownRate: number;
    employeesWithUnknownRate: number;
  };
}

// ---------------------------------------------------------------------------
// Outbound webhook endpoints (notifications module)
// ---------------------------------------------------------------------------

export interface WebhookEndpoint {
  id: string;
  tenantId: string;
  url: string;
  enabled: boolean;
  description: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Only present in the create response, and in an update response when regenerateSecret was set. */
export interface WebhookEndpointWithSecret extends WebhookEndpoint {
  secret: string;
}

export interface CreateWebhookEndpointDto {
  url: string;
  description?: string;
}

export interface UpdateWebhookEndpointDto {
  url?: string;
  enabled?: boolean;
  description?: string;
  regenerateSecret?: boolean;
}

export interface CashKdsAnalyticsReportParams extends AnalyticsReportParams {
  employeeId?: string;
  stationId?: string;
}

export interface CashSessionVarianceRow {
  sessionId: string;
  status: string;
  openedByEmployeeId: string | null;
  openedByEmployeeName: string | null;
  latestCloseCountByEmployeeId: string | null;
  latestCloseCountByEmployeeName: string | null;
  openedAt: string;
  closedAt: string | null;
  openingFloatMinor: number;
  closingCountMinor: number | null;
  expectedCashMinor: number | null;
  varianceMinor: number | null;
  /** Non-null = a movement landed after close, so the variance no longer adds up. */
  reconciliationStaleAt: string | null;
}

export interface CashVarianceTrendRow {
  date: string;
  sessionCount: number;
  totalVarianceMinor: number;
  avgVarianceMinor: number;
}

export interface KdsTicketPerformanceRow {
  stationId: string;
  stationName: string;
  ticketCount: number;
  ticketItemCount: number;
  avgElapsedSeconds: number | null;
  medianElapsedSeconds: number | null;
  p90ElapsedSeconds: number | null;
  p95ElapsedSeconds: number | null;
}

export interface KdsSlaBreachRow {
  stationId: string;
  stationName: string;
  breachCount: number;
  totalCount: number;
  breachRatePercent: number;
}

export interface AnalyticsEmployeeOption {
  id: string;
  name: string;
  isActive: boolean;
}

export interface AnalyticsKdsStationOption {
  id: string;
  name: string;
}

// ============================================
// Tables & floor plan (schema.areas / schema.tables)
// ============================================

// Mirrors `schema.areas` as returned by GET /areas?locationId=...
export interface Area {
  id: string;
  locationId: string;
  name: string;
  code: string;
  displayOrder: number;
  isActive: boolean;
}

export type TableStatus =
  'available' | 'occupied' | 'reserved' | 'cleaning' | 'maintenance' | 'closed';

// Visual shape on the floor plan. Not its own DB column -- schema.tables has no
// `shape` field, so this rides in the existing free-form `settings` jsonb column
// (settings.shape) the same way other per-table display flags would. Absent means
// 'round' (the historical default, before this was ever choosable).
export type TableShape = 'round' | 'square' | 'rectangle';

// Mirrors `schema.tables` as returned by GET /tables?areaId=...
export interface VenueTable {
  id: string;
  areaId: string;
  number: number;
  name: string | null;
  capacity: number;
  status: TableStatus;
  // Free-form canvas coordinates (design units, not pixels or percentages —
  // pos-web's FloorPlan.tsx normalises them into a percentage box per area).
  position: { x?: number; y?: number };
  settings: { shape?: TableShape } & Record<string, unknown>;
  isActive: boolean;
}

// POST /tables (CreateTableDto) — `settings.manage`.
export interface CreateTableDto {
  areaId: string;
  number: number;
  name?: string;
  capacity?: number;
  status?: TableStatus;
  position?: { x: number; y: number };
  settings?: { shape?: TableShape } & Record<string, unknown>;
}

// PUT /tables/:id (UpdateTableDto) — `settings.manage`.
export interface UpdateTableDto {
  number?: number;
  name?: string;
  capacity?: number;
  position?: { x: number; y: number };
  settings?: { shape?: TableShape } & Record<string, unknown>;
}

// GET /owner/dashboard response shapes (OwnerController/OwnerService,
// apps/cloud-api/src/modules/owner/owner.service.ts). `owner.dashboard.view`
// permission, tenant-scoped via request.tenantId server-side.
export interface OwnerDashboardStats {
  totalRevenue: number;
  ordersToday: number;
  activeTables: { active: number; total: number };
  averageRating: number;
  revenueChange: string;
  ordersChange: string;
  ratingChange: string;
}

export interface OwnerRestaurantListItem {
  id: string;
  name: string;
  address: string;
  status: 'active' | 'inactive' | 'suspended';
  tablesCount: number;
  todayRevenue: number;
}

export interface OwnerActivityItem {
  id: string;
  type: 'order' | 'payment' | 'alert' | 'review';
  title: string;
  description: string;
  timestamp: string;
  restaurantId?: string;
}

export interface OwnerLocationMetrics {
  locationId: string;
  locationName: string;
  revenue: number;
  orderCount: number;
  averageTicket: number;
  revenueChangePct: string;
}

export interface OwnerDashboard {
  stats: OwnerDashboardStats;
  restaurants: OwnerRestaurantListItem[];
  recentActivity: OwnerActivityItem[];
  byLocation: OwnerLocationMetrics[];
}

// ============================================
// Device pairing (connection wizard)
// ============================================

// POST /devices/pairing-codes — `settings.manage`. The plaintext code is
// returned exactly once, here; the server keeps only its hash.
export interface DevicePairingCode {
  pairingCodeId: string;
  code: string;
  /** The same code in two groups of four, as the cloud prints it. */
  displayCode?: string;
  deviceType: string;
  expiresAt: string;
}

// GET /devices/pairing-codes/:id — `settings.manage`, tenant-scoped.
export interface PairingCodeStatus {
  pairingCodeId: string;
  deviceType: string;
  locationId: string | null;
  expiresAt: string;
  expired: boolean;
  redeemedAt: string | null;
  device: {
    id: string;
    name: string;
    status: string;
    platform: string | null;
    appVersion: string | null;
    lastSeenAt: string | null;
  } | null;
  /** A heartbeat arrived after redemption: the device is running with its new credential. */
  heardFromSince: boolean;
}

// GET /devices/location-status — `settings.manage`, tenant-scoped. The status is decided by the
// cloud from its own clock and the claim; the page only renders it.
// A device waiting for approval is a pairing request (useTerminalRequests), not a device row.
export type DeviceLinkStatus = 'linked' | 'online' | 'offline';

export interface DeviceSummary {
  /** A waiting row carries the pairing code id. Never shown. */
  id: string;
  name: string;
  deviceType: string;
  status: DeviceLinkStatus;
  lastSeenAt: string | null;
  stationName: string | null;
  pairedOffline: boolean;
}

export interface GatewaySummary extends DeviceSummary {
  /** Addresses from the gateway's last heartbeat. */
  lanUrls: string[];
}

export interface LocationDevices {
  gateway: GatewaySummary | null;
  terminals: DeviceSummary[];
  legacyTerminalCount: number;
}

// POST /onboarding/locate/candidates — `settings.manage`. The gateways that announced themselves
// at the address the device at the restaurant was seen at, for the wizard's own live link code.
export interface GatewayCandidate {
  hostname: string;
  announceId: string;
  /** Four characters the gateway shows on its own screen; the owner compares them. */
  fingerprint: string;
}

export interface GatewayCandidates {
  /** A device at the restaurant has already asked for this code. */
  located: boolean;
  /** The announcement already picked for the code, if any. */
  picked: string | null;
  candidates: GatewayCandidate[];
}

export interface KitchenStationOption {
  id: string;
  name: string;
  code: string;
}

/** GET /devices/terminal-requests: a till or kitchen screen waiting for the owner's approval. */
export interface TerminalRequestView {
  id: string;
  deviceType: 'pos' | 'kds';
  suggestedName: string;
  /** Six digits the device shows on its own screen; the owner compares them before approving. */
  verificationCode: string;
  createdAt: string;
  expiresAt: string;
  /** Another waiting request of the same location shows the same number. */
  duplicateCode: boolean;
}

// ============================================
// First-run onboarding (GET /onboarding/progress and the step routes)
// ============================================

export type OnboardingStepKey =
  'location' | 'stations' | 'owner_pin' | 'menu' | 'tables' | 'connect';
export type OnboardingStepStatus = 'pending' | 'done' | 'skipped';

export interface OnboardingStepView {
  key: OnboardingStepKey;
  status: OnboardingStepStatus;
  completedAt: string | null;
}

export interface OnboardingProgress {
  steps: OnboardingStepView[];
  locationId: string | null;
  complete: boolean;
}

export interface OnboardingPrefill {
  name: string | null;
  address: string | null;
}
