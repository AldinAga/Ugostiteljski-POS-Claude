import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type {
  UnitOfMeasure,
  CreateUnitOfMeasureDto,
  UpdateUnitOfMeasureDto,
  Warehouse,
  CreateWarehouseDto,
  UpdateWarehouseDto,
  Supplier,
  CreateSupplierDto,
  UpdateSupplierDto,
  InventoryProduct,
  CreateInventoryProductDto,
  UpdateInventoryProductDto,
  InventoryLevel,
  InventoryMovement,
  PurchaseOrder,
  CreatePurchaseOrderDto,
  ReceivePurchaseOrderDto,
  StockReceipt,
  CreateStockReceiptDto,
  StockCount,
  StockCountLine,
  CreateStockCountDto,
  SetStockCountLineDto,
  ReorderReportItem,
  StockLevelItem,
  SetOpeningBalanceDto,
  RecordAdjustmentDto,
  RecordWastageDto,
  RecordTransferDto,
  UpsertProductIngredientsDto,
  AnalyticsReportParams,
  AnalyticsReportType,
  AnalyticsReportEnvelope,
  DailySalesReportRow,
  ItemSalesReportRow,
  EmployeeSalesReportRow,
  PaymentsByMethodRow,
  CashKdsAnalyticsReportParams,
  CashSessionVarianceRow,
  CashVarianceTrendRow,
  KdsTicketPerformanceRow,
  KdsSlaBreachRow,
  AnalyticsEmployeeOption,
  AnalyticsKdsStationOption,
  MarginByItemEnvelope,
  PurchasePriceVarianceEnvelope,
  LaborSummaryParams,
  LaborSummaryEnvelope,
  WebhookEndpoint,
  WebhookEndpointWithSecret,
  CreateWebhookEndpointDto,
  UpdateWebhookEndpointDto,
  Location,
  CreateLocationDto,
  UpdateLocationDto,
  LegalEntity,
  OnboardingProgress,
  OnboardingPrefill,
  OnboardingStepKey,
  Employee,
  CreateEmployeeDto,
  UpdateEmployeeDto,
  EmployeeRole,
  Role,
  Tenant,
  UpdateTenantDto,
  SetTenantModuleLocalDisableDto,
  TenantModuleSetting,
  Area,
  VenueTable,
  CreateTableDto,
  UpdateTableDto,
  Category,
  CreateCategoryDto,
  UpdateCategoryDto,
  Product,
  CreateProductDto,
  UpdateProductDto,
  ProductListResponse,
  DeliverySettings,
  UpsertDeliverySettingsDto,
  OwnerDashboard,
  DevicePairingCode,
  PairingCodeStatus,
  LocationDevices,
  GatewayCandidates,
  KitchenStationOption,
  TerminalRequestView,
} from '@/types';

// Base generic hooks
export function useApiQuery<T>(key: string[], endpoint: string, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: key,
    queryFn: () => apiClient.get<T>(endpoint),
    enabled: options?.enabled ?? true,
  });
}

export function useApiMutation<TData, TVariables>(
  endpoint: string,
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'
) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variables: TVariables) => {
      switch (method) {
        case 'POST':
          return apiClient.post<TData>(endpoint, variables);
        case 'PUT':
          return apiClient.put<TData>(endpoint, variables);
        case 'PATCH':
          return apiClient.patch<TData>(endpoint, variables);
        case 'DELETE':
          return apiClient.delete<TData>(endpoint);
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [endpoint.split('/')[1]] });
    },
  });
}

// ============================================
// Inventory & Procurement Hooks
// ============================================

function invalidateInventory(queryClient: ReturnType<typeof useQueryClient>) {
  queryClient.invalidateQueries({ queryKey: ['inventory'] });
}

// Units of Measure
export function useUnitsOfMeasure(tenantId: string, options?: { enabled?: boolean }) {
  return useApiQuery<UnitOfMeasure[]>(
    ['inventory', 'units-of-measure', tenantId],
    `/inventory/units-of-measure?tenantId=${encodeURIComponent(tenantId)}`,
    options
  );
}

export function useCreateUnitOfMeasure() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateUnitOfMeasureDto) =>
      apiClient.post<UnitOfMeasure>('/inventory/units-of-measure', data),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

export function useUpdateUnitOfMeasure() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      tenantId,
      data,
    }: {
      id: string;
      tenantId?: string;
      data: UpdateUnitOfMeasureDto;
    }) => {
      const qs = tenantId ? `?tenantId=${encodeURIComponent(tenantId)}` : '';
      // PATCH, not PUT — InventoryController declares @Patch('units-of-measure/:id').
      return apiClient.patch<UnitOfMeasure>(`/inventory/units-of-measure/${id}${qs}`, data);
    },
    onSuccess: () => invalidateInventory(queryClient),
  });
}

export function useDeleteUnitOfMeasure() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, tenantId }: { id: string; tenantId?: string }) => {
      const qs = tenantId ? `?tenantId=${encodeURIComponent(tenantId)}` : '';
      return apiClient.delete<void>(`/inventory/units-of-measure/${id}${qs}`);
    },
    onSuccess: () => invalidateInventory(queryClient),
  });
}

// Warehouses
export function useWarehouses(tenantId: string, options?: { enabled?: boolean }) {
  return useApiQuery<Warehouse[]>(
    ['inventory', 'warehouses', tenantId],
    `/inventory/warehouses?tenantId=${encodeURIComponent(tenantId)}`,
    options
  );
}

export function useCreateWarehouse() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateWarehouseDto) =>
      apiClient.post<Warehouse>('/inventory/warehouses', data),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

export function useUpdateWarehouse() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      tenantId,
      data,
    }: {
      id: string;
      tenantId?: string;
      data: UpdateWarehouseDto;
    }) => {
      const qs = tenantId ? `?tenantId=${encodeURIComponent(tenantId)}` : '';
      // PATCH, not PUT — InventoryController declares @Patch('warehouses/:id').
      return apiClient.patch<Warehouse>(`/inventory/warehouses/${id}${qs}`, data);
    },
    onSuccess: () => invalidateInventory(queryClient),
  });
}

// Suppliers
export function useSuppliers(tenantId: string, options?: { enabled?: boolean }) {
  return useApiQuery<Supplier[]>(
    ['inventory', 'suppliers', tenantId],
    `/inventory/suppliers?tenantId=${encodeURIComponent(tenantId)}`,
    options
  );
}

export function useCreateSupplier() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateSupplierDto) => apiClient.post<Supplier>('/inventory/suppliers', data),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

export function useUpdateSupplier() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      tenantId,
      data,
    }: {
      id: string;
      tenantId?: string;
      data: UpdateSupplierDto;
    }) => {
      const qs = tenantId ? `?tenantId=${encodeURIComponent(tenantId)}` : '';
      // PATCH, not PUT — InventoryController declares @Patch('suppliers/:id').
      return apiClient.patch<Supplier>(`/inventory/suppliers/${id}${qs}`, data);
    },
    onSuccess: () => invalidateInventory(queryClient),
  });
}

export interface InventoryProductListResponse {
  data: InventoryProduct[];
  meta: { page: number; limit: number; total: number };
}

// Inventory Products
export function useInventoryProducts(
  tenantId: string,
  params?: { category?: string; activeOnly?: boolean; page?: number; limit?: number },
  options?: { enabled?: boolean }
) {
  const searchParams = new URLSearchParams({ tenantId });
  if (params?.category) searchParams.append('category', params.category);
  if (params?.activeOnly !== undefined)
    searchParams.append('activeOnly', String(params.activeOnly));
  if (params?.page) searchParams.append('page', String(params.page));
  if (params?.limit) searchParams.append('limit', String(params.limit));

  return useApiQuery<InventoryProductListResponse>(
    ['inventory', 'products', tenantId, JSON.stringify(params ?? {})],
    `/inventory/products?${searchParams.toString()}`,
    options
  );
}

export function useInventoryProduct(id: string, options?: { enabled?: boolean }) {
  return useApiQuery<InventoryProduct>(['inventory', 'product', id], `/inventory/products/${id}`, {
    enabled: (options?.enabled ?? true) && Boolean(id),
  });
}

export function useCreateInventoryProduct() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateInventoryProductDto) =>
      apiClient.post<InventoryProduct>('/inventory/products', data),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

export function useUpdateInventoryProduct() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      tenantId,
      data,
    }: {
      id: string;
      tenantId?: string;
      data: UpdateInventoryProductDto;
    }) => {
      const qs = tenantId ? `?tenantId=${encodeURIComponent(tenantId)}` : '';
      // PATCH, not PUT — InventoryController declares @Patch('products/:id').
      return apiClient.patch<InventoryProduct>(`/inventory/products/${id}${qs}`, data);
    },
    onSuccess: () => invalidateInventory(queryClient),
  });
}

// NOTE: there is deliberately no `useInventoryLevels` hook. cloud-api's
// InventoryController exposes no GET /inventory/levels route — on-hand
// quantities are only reachable through GET /inventory/reorder-report
// (useReorderReport) and the `levels` relation embedded in a product.

// POST /inventory/products/:id/opening-balance — the controller reads the
// tenant from the `tenantId` QUERY param (@Query('tenantId')), not the body.
export function useSetOpeningBalance() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      inventoryProductId,
      tenantId,
      data,
    }: {
      inventoryProductId: string;
      tenantId: string;
      data: SetOpeningBalanceDto;
    }) =>
      apiClient.post<InventoryLevel>(
        `/inventory/products/${inventoryProductId}/opening-balance?tenantId=${encodeURIComponent(tenantId)}`,
        data
      ),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

export function useRecordAdjustment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: RecordAdjustmentDto) =>
      apiClient.post<InventoryMovement>('/inventory/movements/adjustment', data),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

export function useRecordWastage() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: RecordWastageDto) =>
      apiClient.post<InventoryMovement>('/inventory/movements/wastage', data),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

export function useRecordTransfer() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: RecordTransferDto) =>
      apiClient.post<InventoryMovement>('/inventory/movements/transfer', data),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

// PUT /inventory/products/:id/ingredients — tenant comes from the `tenantId`
// QUERY param; the body carries only `{ ingredients }`.
export function useUpsertProductIngredients() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      productId,
      tenantId,
      data,
    }: {
      productId: string;
      tenantId: string;
      data: UpsertProductIngredientsDto;
    }) =>
      apiClient.put(
        `/inventory/products/${productId}/ingredients?tenantId=${encodeURIComponent(tenantId)}`,
        data
      ),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

export function useInventoryMovements(
  tenantId: string,
  params?: { inventoryProductId?: string; warehouseId?: string; type?: string },
  options?: { enabled?: boolean }
) {
  const searchParams = new URLSearchParams({ tenantId });
  if (params?.inventoryProductId)
    searchParams.append('inventoryProductId', params.inventoryProductId);
  if (params?.warehouseId) searchParams.append('warehouseId', params.warehouseId);
  if (params?.type) searchParams.append('type', params.type);

  // KNOWN CROSS-APP DEFECT (cloud-api, not fixable from admin-web): the listing
  // handler in InventoryController is annotated `@Post('movements')` even though
  // it takes only @Query params and is documented as "List inventory movements".
  // This hook keeps the semantically correct GET; it will start working the
  // moment that decorator is corrected to @Get. Do not "fix" this by switching
  // the client to POST — the server annotation is the bug.
  return useApiQuery<InventoryMovement[]>(
    ['inventory', 'movements', tenantId, JSON.stringify(params ?? {})],
    `/inventory/movements?${searchParams.toString()}`,
    options
  );
}

export function usePurchaseOrders(
  tenantId: string,
  params?: { status?: string; supplierId?: string },
  options?: { enabled?: boolean }
) {
  const searchParams = new URLSearchParams({ tenantId });
  if (params?.status) searchParams.append('status', params.status);
  if (params?.supplierId) searchParams.append('supplierId', params.supplierId);

  return useApiQuery<PurchaseOrder[]>(
    ['inventory', 'purchase-orders', tenantId, JSON.stringify(params ?? {})],
    `/inventory/purchase-orders?${searchParams.toString()}`,
    options
  );
}

export function usePurchaseOrder(id: string, options?: { enabled?: boolean }) {
  return useApiQuery<PurchaseOrder>(
    ['inventory', 'purchase-order', id],
    `/inventory/purchase-orders/${id}`,
    { enabled: (options?.enabled ?? true) && Boolean(id) }
  );
}

export function useCreatePurchaseOrder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreatePurchaseOrderDto) =>
      apiClient.post<PurchaseOrder>('/inventory/purchase-orders', data),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

/**
 * The purchase-order state machine cloud-api actually exposes is:
 *   PATCH /inventory/purchase-orders/:id/submit   (procurement.po.submit)
 *   PATCH /inventory/purchase-orders/:id/receive  (procurement.goods_receipt.post)
 *   PATCH /inventory/purchase-orders/:id/cancel   (procurement.po.cancel)
 * All three are @Patch (not @Post) and all three read the tenant from the
 * `tenantId` QUERY param — the service filters on it, so omitting it makes the
 * UPDATE match zero rows and the route answers 404.
 *
 * There is no `/confirm` route: the `confirmed` status is only reachable via the
 * generic PATCH /inventory/purchase-orders/:id body (`{ status }`), so no
 * dedicated confirm hook exists here.
 */
export function useSubmitPurchaseOrder() {
  const queryClient = useQueryClient();
  return useMutation({
    // The submit route takes no @Body — only :id and ?tenantId.
    mutationFn: ({ id, tenantId }: { id: string; tenantId: string }) =>
      apiClient.patch<PurchaseOrder>(
        `/inventory/purchase-orders/${id}/submit?tenantId=${encodeURIComponent(tenantId)}`,
        {}
      ),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

export function useReceivePurchaseOrder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      tenantId,
      data,
    }: {
      id: string;
      tenantId: string;
      data: ReceivePurchaseOrderDto;
    }) =>
      apiClient.patch<PurchaseOrder>(
        `/inventory/purchase-orders/${id}/receive?tenantId=${encodeURIComponent(tenantId)}`,
        data
      ),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

export function useCancelPurchaseOrder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, tenantId }: { id: string; tenantId: string }) =>
      apiClient.patch<PurchaseOrder>(
        `/inventory/purchase-orders/${id}/cancel?tenantId=${encodeURIComponent(tenantId)}`,
        {}
      ),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

export function useStockReceipts(
  tenantId: string,
  params?: { status?: string },
  options?: { enabled?: boolean }
) {
  const searchParams = new URLSearchParams({ tenantId });
  if (params?.status) searchParams.append('status', params.status);

  return useApiQuery<StockReceipt[]>(
    ['inventory', 'stock-receipts', tenantId, JSON.stringify(params ?? {})],
    `/inventory/stock-receipts?${searchParams.toString()}`,
    options
  );
}

export function useCreateStockReceipt() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateStockReceiptDto) =>
      apiClient.post<StockReceipt>('/inventory/stock-receipts', data),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

// PATCH (not POST) /inventory/stock-receipts/:id/post?tenantId=…
export function usePostStockReceipt() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, tenantId }: { id: string; tenantId: string }) =>
      apiClient.patch<StockReceipt>(
        `/inventory/stock-receipts/${id}/post?tenantId=${encodeURIComponent(tenantId)}`,
        {}
      ),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

export function useStockCounts(
  tenantId: string,
  params?: { warehouseId?: string; status?: string },
  options?: { enabled?: boolean }
) {
  const searchParams = new URLSearchParams({ tenantId });
  if (params?.warehouseId) searchParams.append('warehouseId', params.warehouseId);
  if (params?.status) searchParams.append('status', params.status);

  return useApiQuery<StockCount[]>(
    ['inventory', 'stock-counts', tenantId, JSON.stringify(params ?? {})],
    `/inventory/stock-counts?${searchParams.toString()}`,
    options
  );
}

export function useCreateStockCount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateStockCountDto) =>
      apiClient.post<StockCount>('/inventory/stock-counts', data),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

export function useStockCount(tenantId: string, id: string, options?: { enabled?: boolean }) {
  return useApiQuery<StockCount>(
    ['inventory', 'stock-counts', tenantId, 'detail', id],
    `/inventory/stock-counts/${id}?tenantId=${encodeURIComponent(tenantId)}`,
    options
  );
}

// PATCH /inventory/stock-counts/:id/start moves draft -> in_progress (set-line needs in_progress).
export function useStartStockCount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, tenantId }: { id: string; tenantId: string }) =>
      apiClient.patch<StockCount>(
        `/inventory/stock-counts/${id}/start?tenantId=${encodeURIComponent(tenantId)}`,
        {}
      ),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

// The route is PATCH `stock-counts/:id/set-line` — there is no `/lines`
// collection route on InventoryController.
export function useSetStockCountLine() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      tenantId,
      data,
    }: {
      id: string;
      tenantId: string;
      data: SetStockCountLineDto;
    }) =>
      apiClient.patch<StockCountLine>(
        `/inventory/stock-counts/${id}/set-line?tenantId=${encodeURIComponent(tenantId)}`,
        data
      ),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

// PATCH (not POST) /inventory/stock-counts/:id/complete?tenantId=…
export function useCompleteStockCount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, tenantId }: { id: string; tenantId: string }) =>
      apiClient.patch<StockCount>(
        `/inventory/stock-counts/${id}/complete?tenantId=${encodeURIComponent(tenantId)}`,
        {}
      ),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

// PATCH (not POST) /inventory/stock-counts/:id/post?tenantId=…
export function usePostStockCount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, tenantId }: { id: string; tenantId: string }) =>
      apiClient.patch<StockCount>(
        `/inventory/stock-counts/${id}/post?tenantId=${encodeURIComponent(tenantId)}`,
        {}
      ),
    onSuccess: () => invalidateInventory(queryClient),
  });
}

export function useReorderReport(
  tenantId: string,
  warehouseId?: string,
  options?: { enabled?: boolean }
) {
  const searchParams = new URLSearchParams({ tenantId });
  if (warehouseId) searchParams.append('warehouseId', warehouseId);

  return useApiQuery<ReorderReportItem[]>(
    ['inventory', 'reorder-report', tenantId, warehouseId ?? ''],
    `/inventory/reorder-report?${searchParams.toString()}`,
    options
  );
}

// GET /inventory/stock-levels — every product with aggregated on-hand
// quantity, unlike useReorderReport which the server pre-filters to only
// items needing reorder. Backs the Lager dashboard (summary cards, full
// table with status badges).
export function useStockLevels(
  tenantId: string,
  params?: { warehouseId?: string; category?: string; activeOnly?: boolean },
  options?: { enabled?: boolean }
) {
  const searchParams = new URLSearchParams({ tenantId });
  if (params?.warehouseId) searchParams.append('warehouseId', params.warehouseId);
  if (params?.category) searchParams.append('category', params.category);
  if (params?.activeOnly !== undefined)
    searchParams.append('activeOnly', String(params.activeOnly));

  return useApiQuery<StockLevelItem[]>(
    ['inventory', 'stock-levels', tenantId, JSON.stringify(params ?? {})],
    `/inventory/stock-levels?${searchParams.toString()}`,
    options
  );
}

// ============================================
// Locations
// ============================================

export function useLocations(
  // `tenantId` stays as this hook's own cache-key/enabled-gate input — this
  // app is single-tenant-per-session, but the query key still needs SOME
  // value to key on. It is no longer sent to the server: LocationController
  // reads the authenticated tenant from the request, never the query string.
  tenantId: string,
  params?: { activeOnly?: boolean },
  options?: { enabled?: boolean }
) {
  const searchParams = new URLSearchParams();
  // LocationController.findAll only narrows to active rows when the query
  // param is the literal string 'true'; anything else lists everything.
  if (params?.activeOnly) searchParams.append('activeOnly', 'true');
  const qs = searchParams.toString();

  return useApiQuery<Location[]>(
    ['locations', tenantId, params?.activeOnly ? 'active' : 'all'],
    qs ? `/locations?${qs}` : '/locations',
    { enabled: (options?.enabled ?? true) && Boolean(tenantId) }
  );
}

function invalidateLocations(queryClient: ReturnType<typeof useQueryClient>) {
  queryClient.invalidateQueries({ queryKey: ['locations'] });
}

// ============================================
// Owner dashboard (cross-location aggregation)
// ============================================

// GET /owner/dashboard — @RequirePermission('owner.dashboard.view'),
// tenant-scoped server-side via request.tenantId (OwnerController never
// takes a tenant/location id from the client for this route).
export function useOwnerDashboard(tenantId: string, options?: { enabled?: boolean }) {
  return useApiQuery<OwnerDashboard>(['owner', 'dashboard', tenantId], '/owner/dashboard', {
    enabled: (options?.enabled ?? true) && Boolean(tenantId),
  });
}

// POST /locations — @RequirePermission('settings.manage')
export function useCreateLocation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateLocationDto) => apiClient.post<Location>('/locations', data),
    onSuccess: () => invalidateLocations(queryClient),
  });
}

// PUT /locations/:id — @RequirePermission('settings.manage')
export function useUpdateLocation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: UpdateLocationDto }) =>
      apiClient.put<Location>(`/locations/${id}`, data),
    onSuccess: () => invalidateLocations(queryClient),
  });
}

// DELETE /locations/:id — deactivates (isActive = false), does not hard-delete.
export function useDeactivateLocation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiClient.delete<void>(`/locations/${id}`),
    onSuccess: () => invalidateLocations(queryClient),
  });
}

// GET /legal-entities — required to create a location (CreateLocationDto's
// legalEntityId is a mandatory UUID). `tenantId` is kept as this hook's own
// cache-key/enabled-gate input, same reasoning as useLocations above; the
// server reads the authenticated tenant, never a query parameter.
export function useLegalEntities(tenantId: string, options?: { enabled?: boolean }) {
  return useApiQuery<LegalEntity[]>(['legal-entities', tenantId], '/legal-entities', {
    enabled: (options?.enabled ?? true) && Boolean(tenantId),
  });
}

// ============================================
// Areas & Tables (floor plan)
// ============================================

// GET /areas?locationId=... carries no @RequirePermission — read-only for any
// authenticated employee, same as GET /locations.
export function useAreas(locationId: string, options?: { enabled?: boolean }) {
  return useApiQuery<Area[]>(
    ['areas', locationId],
    `/areas?locationId=${encodeURIComponent(locationId)}`,
    { enabled: (options?.enabled ?? true) && Boolean(locationId) }
  );
}

// GET /tables?areaId=... — activeOnly defaults to false here (unlike
// pos-web's own table picker) because the editor needs to show and let a
// manager re-enable a deactivated table, not just the ones a cashier can
// currently seat a party at.
export function useTables(
  areaId: string,
  params?: { activeOnly?: boolean },
  options?: { enabled?: boolean }
) {
  const qs = new URLSearchParams({ areaId });
  if (params?.activeOnly) qs.set('activeOnly', 'true');

  return useApiQuery<VenueTable[]>(
    ['tables', areaId, params?.activeOnly ? 'active' : 'all'],
    `/tables?${qs}`,
    {
      enabled: (options?.enabled ?? true) && Boolean(areaId),
    }
  );
}

function invalidateTables(queryClient: ReturnType<typeof useQueryClient>, areaId?: string) {
  queryClient.invalidateQueries({ queryKey: areaId ? ['tables', areaId] : ['tables'] });
}

// POST /tables — @RequirePermission('settings.manage')
export function useCreateTable() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateTableDto) => apiClient.post<VenueTable>('/tables', data),
    onSuccess: (table) => invalidateTables(queryClient, table.areaId),
  });
}

// PUT /tables/:id — @RequirePermission('settings.manage'). Used both for the
// name/capacity edit form and for a drag-to-reposition drop (position only).
export function useUpdateTable() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: UpdateTableDto }) =>
      apiClient.put<VenueTable>(`/tables/${id}`, data),
    onSuccess: (table) => invalidateTables(queryClient, table.areaId),
  });
}

// DELETE /tables/:id — deactivates (isActive = false), does not hard-delete.
export function useDeactivateTable() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; areaId: string }) => apiClient.delete<void>(`/tables/${id}`),
    onSuccess: (_data, variables) => invalidateTables(queryClient, variables.areaId),
  });
}

// ============================================
// Employees & Roles (identity)
// ============================================

function invalidateEmployees(queryClient: ReturnType<typeof useQueryClient>) {
  queryClient.invalidateQueries({ queryKey: ['employees'] });
}

/**
 * GET /employees — @RequirePermission('tenancy.users.manage').
 * The tenant comes from the authenticated request server-side; there is no
 * tenantId query param on this endpoint.
 */
export function useEmployees(params?: { activeOnly?: boolean }, options?: { enabled?: boolean }) {
  const qs = params?.activeOnly ? '?activeOnly=true' : '';
  return useApiQuery<Employee[]>(
    ['employees', params?.activeOnly ? 'active' : 'all'],
    `/employees${qs}`,
    options
  );
}

export function useCreateEmployee() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateEmployeeDto) => apiClient.post<Employee>('/employees', data),
    onSuccess: () => invalidateEmployees(queryClient),
  });
}

export function useUpdateEmployee() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: UpdateEmployeeDto }) =>
      apiClient.put<Employee>(`/employees/${id}`, data),
    onSuccess: () => invalidateEmployees(queryClient),
  });
}

/**
 * PUT /employees/:id/pin sets another employee's PIN. A till signs in with the PIN alone, so this
 * is the only way a manager can give an existing employee one. 400 PIN_FORMAT / 409 PIN_TAKEN
 * carry a `code` on the thrown error. No query is invalidated: the PIN is never in a list row.
 */
export function useSetEmployeePin() {
  return useMutation({
    mutationFn: ({ id, pin }: { id: string; pin: string }) =>
      apiClient.put<{ updated: true }>(`/employees/${id}/pin`, { pin }),
  });
}

/** DELETE /employees/:id deactivates the employee (204), never hard-deletes. */
export function useDeactivateEmployee() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiClient.delete<void>(`/employees/${id}`),
    onSuccess: () => invalidateEmployees(queryClient),
  });
}

export function useEmployeeRoles(employeeId: string, options?: { enabled?: boolean }) {
  return useApiQuery<EmployeeRole[]>(
    ['employees', 'roles', employeeId],
    `/employees/${employeeId}/roles`,
    { enabled: (options?.enabled ?? true) && Boolean(employeeId) }
  );
}

export function useAssignEmployeeRole() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ employeeId, roleId }: { employeeId: string; roleId: string }) =>
      apiClient.post<{ assigned: boolean }>(`/employees/${employeeId}/roles`, { roleId }),
    onSuccess: () => invalidateEmployees(queryClient),
  });
}

export function useRevokeEmployeeRole() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ employeeId, roleId }: { employeeId: string; roleId: string }) =>
      apiClient.delete<{ revoked: boolean }>(`/employees/${employeeId}/roles/${roleId}`),
    onSuccess: () => invalidateEmployees(queryClient),
  });
}

/** GET /roles — @RequirePermission('tenancy.roles.manage'), tenant from the JWT. */
export function useRoles(options?: { enabled?: boolean }) {
  return useApiQuery<Role[]>(['roles'], '/roles', options);
}

// ============================================
// Tenant profile & module toggles
// ============================================

export function useTenant(tenantId: string, options?: { enabled?: boolean }) {
  return useApiQuery<Tenant>(['tenant', tenantId], `/tenants/${tenantId}`, {
    enabled: (options?.enabled ?? true) && Boolean(tenantId),
  });
}

// PUT /tenants/:id — @RequirePermission('settings.manage')
export function useUpdateTenant() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: UpdateTenantDto }) =>
      apiClient.put<Tenant>(`/tenants/${id}`, data),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['tenant'] }),
  });
}

/**
 * PATCH /modules/:moduleKey — @RequirePermission('tenancy.modules.manage').
 * The tenant's own admin voluntarily disabling/re-enabling a module their plan
 * already grants (LOCAL TENANT DISABLE tier). `setByActorType` is hardcoded to
 * 'tenant_admin' server-side and is not settable from here.
 *
 * NOTE: cloud-api exposes no GET counterpart for these rows, so the current
 * per-module state cannot be read back — only written.
 */
export function useSetTenantModuleEnabled() {
  return useMutation({
    mutationFn: ({
      moduleKey,
      data,
    }: {
      moduleKey: string;
      data: SetTenantModuleLocalDisableDto;
    }) => apiClient.patch<TenantModuleSetting>(`/modules/${encodeURIComponent(moduleKey)}`, data),
  });
}

// ============================================
// Analytics / Reports
// ============================================

// locationId is required by cloud-api's AnalyticsRangeDto (@IsUUID()).
export function buildAnalyticsQuery(params: Partial<AnalyticsReportParams>): string {
  const searchParams = new URLSearchParams();
  if (params.locationId) searchParams.append('locationId', params.locationId);
  if (params.from) searchParams.append('from', params.from);
  if (params.to) searchParams.append('to', params.to);
  return searchParams.toString();
}

export function useDailySalesReport(
  tenantId: string,
  params: AnalyticsReportParams,
  options?: { enabled?: boolean }
) {
  const qs = buildAnalyticsQuery(params);
  return useApiQuery<AnalyticsReportEnvelope<DailySalesReportRow>>(
    ['analytics', 'sales-daily', tenantId, JSON.stringify(params)],
    `/analytics/sales/daily?${qs}`,
    { enabled: (options?.enabled ?? true) && Boolean(tenantId) && Boolean(params.locationId) }
  );
}

export function useItemSalesReport(
  tenantId: string,
  params: AnalyticsReportParams,
  options?: { enabled?: boolean }
) {
  const qs = buildAnalyticsQuery(params);
  return useApiQuery<AnalyticsReportEnvelope<ItemSalesReportRow>>(
    ['analytics', 'sales-by-item', tenantId, JSON.stringify(params)],
    `/analytics/sales/by-item?${qs}`,
    { enabled: (options?.enabled ?? true) && Boolean(tenantId) && Boolean(params.locationId) }
  );
}

export function useMarginByItemReport(
  tenantId: string,
  params: AnalyticsReportParams,
  options?: { enabled?: boolean }
) {
  const qs = buildAnalyticsQuery(params);
  return useApiQuery<MarginByItemEnvelope>(
    ['analytics', 'margin-by-item', tenantId, JSON.stringify(params)],
    `/analytics/margin-by-item?${qs}`,
    { enabled: (options?.enabled ?? true) && Boolean(tenantId) && Boolean(params.locationId) }
  );
}

export function usePurchasePriceVarianceReport(
  tenantId: string,
  params: AnalyticsReportParams,
  options?: { enabled?: boolean }
) {
  const qs = buildAnalyticsQuery(params);
  return useApiQuery<PurchasePriceVarianceEnvelope>(
    ['analytics', 'purchase-price-variance', tenantId, JSON.stringify(params)],
    `/analytics/purchase-price-variance?${qs}`,
    { enabled: (options?.enabled ?? true) && Boolean(tenantId) && Boolean(params.locationId) }
  );
}

export function useLaborSummaryReport(
  tenantId: string,
  params: LaborSummaryParams,
  options?: { enabled?: boolean }
) {
  const searchParams = new URLSearchParams();
  searchParams.append('from', params.from);
  searchParams.append('to', params.to);
  if (params.locationId) searchParams.append('locationId', params.locationId);
  if (params.employeeId) searchParams.append('employeeId', params.employeeId);
  return useApiQuery<LaborSummaryEnvelope>(
    ['shifts', 'labor-summary', tenantId, JSON.stringify(params)],
    `/shifts/reports/labor-summary?${searchParams.toString()}`,
    {
      enabled:
        (options?.enabled ?? true) &&
        Boolean(tenantId) &&
        Boolean(params.from) &&
        Boolean(params.to),
    }
  );
}

// ---------------------------------------------------------------------------
// Outbound webhook endpoints (notifications module)
// ---------------------------------------------------------------------------

export function useWebhookEndpoints(tenantId: string, options?: { enabled?: boolean }) {
  return useApiQuery<WebhookEndpoint[]>(
    ['webhook-endpoints', tenantId],
    '/notification-webhook-endpoints',
    { enabled: (options?.enabled ?? true) && Boolean(tenantId) }
  );
}

export function useCreateWebhookEndpoint() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateWebhookEndpointDto) =>
      apiClient.post<WebhookEndpointWithSecret>('/notification-webhook-endpoints', data),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['webhook-endpoints'] }),
  });
}

export function useUpdateWebhookEndpoint() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: UpdateWebhookEndpointDto }) =>
      apiClient.patch<WebhookEndpointWithSecret | WebhookEndpoint>(
        `/notification-webhook-endpoints/${id}`,
        data
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['webhook-endpoints'] }),
  });
}

export function useDeleteWebhookEndpoint() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiClient.delete<void>(`/notification-webhook-endpoints/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['webhook-endpoints'] }),
  });
}

export function useEmployeeSalesReport(
  tenantId: string,
  params: AnalyticsReportParams,
  options?: { enabled?: boolean }
) {
  const qs = buildAnalyticsQuery(params);
  return useApiQuery<AnalyticsReportEnvelope<EmployeeSalesReportRow>>(
    ['analytics', 'sales-by-employee', tenantId, JSON.stringify(params)],
    `/analytics/sales/by-employee?${qs}`,
    { enabled: (options?.enabled ?? true) && Boolean(tenantId) && Boolean(params.locationId) }
  );
}

export function usePaymentsByMethodReport(
  tenantId: string,
  params: AnalyticsReportParams,
  options?: { enabled?: boolean }
) {
  const qs = buildAnalyticsQuery(params);
  return useApiQuery<AnalyticsReportEnvelope<PaymentsByMethodRow>>(
    ['analytics', 'payments-by-method', tenantId, JSON.stringify(params)],
    `/analytics/payments/by-method?${qs}`,
    { enabled: (options?.enabled ?? true) && Boolean(tenantId) && Boolean(params.locationId) }
  );
}

function buildCashKdsAnalyticsQuery(params: Partial<CashKdsAnalyticsReportParams>): string {
  const searchParams = new URLSearchParams(buildAnalyticsQuery(params));
  if (params.employeeId) searchParams.append('employeeId', params.employeeId);
  if (params.stationId) searchParams.append('stationId', params.stationId);
  return searchParams.toString();
}

export function buildAnalyticsExportUrl(
  baseUrl: string,
  report: AnalyticsReportType,
  params?: CashKdsAnalyticsReportParams
): string {
  const searchParams = new URLSearchParams();
  searchParams.append('report', report);
  if (params?.locationId) searchParams.append('locationId', params.locationId);
  if (params?.from) searchParams.append('from', params.from);
  if (params?.to) searchParams.append('to', params.to);
  if (params?.employeeId) searchParams.append('employeeId', params.employeeId);
  if (params?.stationId) searchParams.append('stationId', params.stationId);
  return `${baseUrl}/analytics/export/csv?${searchParams.toString()}`;
}

// ---------------------------------------------------------------------------
// Cash rekonsilijacija / KDS performanse (nadovezuje se na Analytics modul)
// ---------------------------------------------------------------------------

export function useCashSessionsReport(
  tenantId: string,
  params: CashKdsAnalyticsReportParams,
  options?: { enabled?: boolean }
) {
  const qs = buildCashKdsAnalyticsQuery(params);
  return useApiQuery<AnalyticsReportEnvelope<CashSessionVarianceRow>>(
    ['analytics', 'cash-sessions', tenantId, JSON.stringify(params)],
    `/analytics/cash/sessions?${qs}`,
    {
      enabled:
        (options?.enabled ?? true) &&
        Boolean(tenantId) &&
        Boolean(params.locationId) &&
        Boolean(params.from) &&
        Boolean(params.to),
    }
  );
}

export function useCashTrendReport(
  tenantId: string,
  params: CashKdsAnalyticsReportParams,
  options?: { enabled?: boolean }
) {
  const qs = buildCashKdsAnalyticsQuery(params);
  return useApiQuery<AnalyticsReportEnvelope<CashVarianceTrendRow>>(
    ['analytics', 'cash-trend', tenantId, JSON.stringify(params)],
    `/analytics/cash/trend?${qs}`,
    {
      enabled:
        (options?.enabled ?? true) &&
        Boolean(tenantId) &&
        Boolean(params.locationId) &&
        Boolean(params.from) &&
        Boolean(params.to),
    }
  );
}

export function useKdsPerformanceReport(
  tenantId: string,
  params: CashKdsAnalyticsReportParams,
  options?: { enabled?: boolean }
) {
  const qs = buildCashKdsAnalyticsQuery(params);
  return useApiQuery<AnalyticsReportEnvelope<KdsTicketPerformanceRow>>(
    ['analytics', 'kds-performance', tenantId, JSON.stringify(params)],
    `/analytics/kds/performance?${qs}`,
    {
      enabled:
        (options?.enabled ?? true) &&
        Boolean(tenantId) &&
        Boolean(params.locationId) &&
        Boolean(params.from) &&
        Boolean(params.to),
    }
  );
}

export function useKdsSlaBreachReport(
  tenantId: string,
  params: CashKdsAnalyticsReportParams,
  options?: { enabled?: boolean }
) {
  const qs = buildCashKdsAnalyticsQuery(params);
  return useApiQuery<AnalyticsReportEnvelope<KdsSlaBreachRow>>(
    ['analytics', 'kds-sla-breach', tenantId, JSON.stringify(params)],
    `/analytics/kds/sla-breach?${qs}`,
    {
      enabled:
        (options?.enabled ?? true) &&
        Boolean(tenantId) &&
        Boolean(params.locationId) &&
        Boolean(params.from) &&
        Boolean(params.to),
    }
  );
}

/**
 * `/analytics/filters/employees` — svi zaposleni tenanta (aktivni i
 * neaktivni, sa `isActive`), gated samo sa `analytics.reports.view` (za
 * razliku od `/employees` koji traži `tenancy.users.manage`).
 */
export function useAnalyticsEmployees(tenantId: string, options?: { enabled?: boolean }) {
  return useApiQuery<AnalyticsEmployeeOption[]>(
    ['analytics', 'filters', 'employees', tenantId],
    '/analytics/filters/employees',
    { enabled: (options?.enabled ?? true) && Boolean(tenantId) }
  );
}

/**
 * `/analytics/filters/kds-stations` — stanice lokacije, gated samo sa
 * `analytics.reports.view` (za razliku od `/kds/stations` koji traži
 * production modul).
 */
export function useAnalyticsKdsStations(
  tenantId: string,
  locationId: string,
  options?: { enabled?: boolean }
) {
  return useApiQuery<AnalyticsKdsStationOption[]>(
    ['analytics', 'filters', 'kds-stations', tenantId, locationId],
    `/analytics/filters/kds-stations?${new URLSearchParams({ locationId }).toString()}`,
    { enabled: (options?.enabled ?? true) && Boolean(tenantId) && Boolean(locationId) }
  );
}

// ============================================
// Catalog Hooks (kategorije i jela/pica — meni)
// ============================================

function invalidateCatalog(queryClient: ReturnType<typeof useQueryClient>) {
  queryClient.invalidateQueries({ queryKey: ['catalog'] });
}

export function useCategories(options?: { activeOnly?: boolean; enabled?: boolean }) {
  const qs = options?.activeOnly === false ? '?activeOnly=false' : '';
  return useApiQuery<Category[]>(
    ['catalog', 'categories', String(options?.activeOnly ?? true)],
    `/catalog/categories${qs}`,
    { enabled: options?.enabled }
  );
}

export function useCreateCategory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateCategoryDto) => apiClient.post<Category>('/catalog/categories', data),
    onSuccess: () => invalidateCatalog(queryClient),
  });
}

export function useUpdateCategory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: UpdateCategoryDto }) =>
      apiClient.patch<Category>(`/catalog/categories/${id}`, data),
    onSuccess: () => invalidateCatalog(queryClient),
  });
}

export function useDeactivateCategory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiClient.post<Category>(`/catalog/categories/${id}/deactivate`, {}),
    onSuccess: () => invalidateCatalog(queryClient),
  });
}

export function useDeleteCategory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiClient.delete<void>(`/catalog/categories/${id}`),
    onSuccess: () => invalidateCatalog(queryClient),
  });
}

export function useUploadCategoryImage() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, file }: { id: string; file: File }) =>
      apiClient.postFile<Category>(`/catalog/categories/${id}/image`, file),
    onSuccess: () => invalidateCatalog(queryClient),
  });
}

export function useProducts(
  params?: { categoryId?: string; activeOnly?: boolean; page?: number; limit?: number },
  options?: { enabled?: boolean }
) {
  const searchParams = new URLSearchParams();
  if (params?.categoryId) searchParams.append('categoryId', params.categoryId);
  if (params?.activeOnly !== undefined)
    searchParams.append('activeOnly', String(params.activeOnly));
  if (params?.page) searchParams.append('page', String(params.page));
  if (params?.limit) searchParams.append('limit', String(params.limit));

  return useApiQuery<ProductListResponse>(
    ['catalog', 'products', JSON.stringify(params ?? {})],
    `/catalog/products?${searchParams.toString()}`,
    options
  );
}

export function useCreateProduct() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateProductDto) => apiClient.post<Product>('/catalog/products', data),
    onSuccess: () => invalidateCatalog(queryClient),
  });
}

export function useUpdateProduct() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: UpdateProductDto }) =>
      apiClient.put<Product>(`/catalog/products/${id}`, data),
    onSuccess: () => invalidateCatalog(queryClient),
  });
}

export function useDeleteProduct() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiClient.delete<void>(`/catalog/products/${id}`),
    onSuccess: () => invalidateCatalog(queryClient),
  });
}

export function useUploadProductImage() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, file }: { id: string; file: File }) =>
      apiClient.postFile<Product>(`/catalog/products/${id}/image`, file),
    onSuccess: () => invalidateCatalog(queryClient),
  });
}

// ============================================
// Delivery (Wolt/Glovo) Settings Hooks
// ============================================

export function useDeliverySettings(options?: { enabled?: boolean }) {
  return useApiQuery<DeliverySettings[]>(['delivery', 'settings'], '/delivery/settings', options);
}

export function useUpsertDeliverySettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: UpsertDeliverySettingsDto) =>
      apiClient.put<DeliverySettings>('/delivery/settings', data),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['delivery'] }),
  });
}

// ============================================
// Tenant Branding Hooks (logo / accent colour / guest-web hero photo)
// ============================================

export function useUploadTenantLogo() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ tenantId, file }: { tenantId: string; file: File }) =>
      apiClient.postFile<Tenant>(`/tenants/${tenantId}/branding/logo`, file),
    // The page and the sidebar read the tenant under ['tenant', id]; refreshing only ['tenants']
    // left the old (or no) logo on screen after a successful upload.
    onSuccess: (tenant, { tenantId }) => {
      queryClient.setQueryData(['tenant', tenantId], tenant);
      void queryClient.invalidateQueries({ queryKey: ['tenant'] });
      void queryClient.invalidateQueries({ queryKey: ['tenants'] });
    },
  });
}

export function useUploadTenantBackground() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ tenantId, file }: { tenantId: string; file: File }) =>
      apiClient.postFile<Tenant>(`/tenants/${tenantId}/branding/background`, file),
    onSuccess: (tenant, { tenantId }) => {
      queryClient.setQueryData(['tenant', tenantId], tenant);
      void queryClient.invalidateQueries({ queryKey: ['tenant'] });
      void queryClient.invalidateQueries({ queryKey: ['tenants'] });
    },
  });
}

// ============================================
// Device pairing (restaurant connection wizard)
// ============================================

// POST /devices/pairing-codes — @RequirePermission('settings.manage'). The DTO
// still validates `tenantId`, but DeviceController overwrites it with the
// authenticated tenant, so the value sent here only has to be well-formed.
export function useGeneratePairingCode() {
  return useMutation({
    mutationFn: (data: { tenantId: string; locationId: string; deviceType: 'site_gateway' }) =>
      apiClient.post<DevicePairingCode>('/devices/pairing-codes', data),
  });
}

// GET /devices/pairing-codes/:id — polled while the operator types the code
// into the gateway; stops once the gateway has been heard from or the code died.
export function usePairingCodeStatus(pairingCodeId: string | null, intervalMs = 3000) {
  return useQuery({
    queryKey: ['devices', 'pairing-codes', pairingCodeId],
    queryFn: () => apiClient.get<PairingCodeStatus>(`/devices/pairing-codes/${pairingCodeId}`),
    enabled: Boolean(pairingCodeId),
    refetchInterval: (query) => {
      const data = query.state.data;
      if (data?.heardFromSince || (data?.expired && !data.redeemedAt)) return false;
      return intervalMs;
    },
  });
}

const LOCATION_DEVICES_KEY = ['devices', 'location-status'];

/** GET /devices/location-status, polled every 3 s while the connect page is open. */
export function useLocationDevices(locationId: string | null, intervalMs = 3000) {
  return useQuery({
    queryKey: [...LOCATION_DEVICES_KEY, locationId],
    queryFn: () =>
      apiClient.get<LocationDevices>(
        `/devices/location-status?${new URLSearchParams({ locationId: locationId ?? '' }).toString()}`
      ),
    enabled: Boolean(locationId),
    refetchInterval: intervalMs,
  });
}

/** POST /devices/:id/revoke. Revoking a gateway also revokes its terminals (server side). */
export function useRevokeDevice() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (deviceId: string) => apiClient.post<unknown>(`/devices/${deviceId}/revoke`, {}),
    onSettled: () => queryClient.invalidateQueries({ queryKey: LOCATION_DEVICES_KEY }),
  });
}

/**
 * POST /devices/:id/replace-gateway ("Zameni gateway"): revokes every active gateway of that
 * gateway's location, with their terminals, not only the one the wizard shows.
 */
export function useReplaceGateway() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (gatewayId: string) =>
      apiClient.post<{ revokedGatewayIds: string[]; revokedTerminalIds: string[] }>(
        `/devices/${gatewayId}/replace-gateway`,
        {}
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: LOCATION_DEVICES_KEY }),
  });
}

const TERMINAL_REQUESTS_KEY = ['devices', 'terminal-requests'];

/**
 * GET /devices/terminal-requests, polled every 2 s while the panel is open: the owner is usually
 * standing next to the new till, which shows its number the moment the gateway relays it.
 */
export function useTerminalRequests(locationId: string | null, intervalMs = 2000) {
  return useQuery({
    queryKey: [...TERMINAL_REQUESTS_KEY, locationId],
    queryFn: () =>
      apiClient.get<TerminalRequestView[]>(
        `/devices/terminal-requests?${new URLSearchParams({ locationId: locationId ?? '' }).toString()}`
      ),
    enabled: Boolean(locationId),
    refetchInterval: intervalMs,
  });
}

/**
 * POST /devices/terminal-requests/:id/approve. Settled either way: an approval adds a device row,
 * and a refusal (already decided, expired) means the waiting list is out of date.
 */
export function useApproveTerminalRequest() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: { id: string; name: string; kitchenStationId?: string }) =>
      apiClient.post<{ terminalDeviceId: string }>(
        `/devices/terminal-requests/${encodeURIComponent(id)}/approve`,
        body
      ),
    // Returned, so mutateAsync resolves only once the refreshed list (without this card) is in.
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: TERMINAL_REQUESTS_KEY }),
        queryClient.invalidateQueries({ queryKey: LOCATION_DEVICES_KEY }),
      ]),
  });
}

/** POST /devices/terminal-requests/:id/reject. Settles after the list refetch, like approve. */
export function useRejectTerminalRequest() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiClient.post<unknown>(`/devices/terminal-requests/${encodeURIComponent(id)}/reject`, {}),
    onSettled: () => queryClient.invalidateQueries({ queryKey: TERMINAL_REQUESTS_KEY }),
  });
}

/** GET /kds/stations: the stations a kitchen screen can be bound to. */
export function useKitchenStations(locationId: string | null) {
  return useQuery({
    queryKey: ['kds', 'stations', locationId],
    queryFn: () =>
      apiClient.get<KitchenStationOption[]>(
        `/kds/stations?${new URLSearchParams({ locationId: locationId ?? '' }).toString()}`
      ),
    enabled: Boolean(locationId),
  });
}

/**
 * POST /onboarding/locate/candidates: the announced gateways offered for the wizard's own link
 * code. Matched by the cloud on the address the device at the restaurant was seen at, so it works
 * from wherever the owner is.
 */
export function useGatewayCandidates() {
  return useMutation({
    mutationFn: (code: string) =>
      apiClient.post<GatewayCandidates>('/onboarding/locate/candidates', { code }),
  });
}

/** POST /onboarding/locate/select: the owner's pick. The first pick for a code is final (409 after). */
export function useSelectGateway() {
  return useMutation({
    mutationFn: (data: { code: string; announceId: string }) =>
      apiClient.post<{ ok: true }>('/onboarding/locate/select', data),
  });
}

/**
 * POST /devices/gateway-claims: the owner types the code the gateway shows on its own screen. Every
 * miss is the same 404 ("Kod nije ispravan ili je istekao."), so the caller shows the server text.
 */
export function useClaimGateway() {
  return useMutation({
    mutationFn: (data: { code: string; locationId: string }) =>
      apiClient.post<{ hostname: string; lanUrls: string[] }>('/devices/gateway-claims', data),
  });
}

// ============================================
// First-run onboarding ("Prvo pokretanje")
// ============================================

const ONBOARDING_PROGRESS_KEY = ['onboarding', 'progress'];

/** GET /onboarding/progress. Behind settings.manage, so callers pass `enabled` from that permission. */
export function useOnboardingProgress(options?: { enabled?: boolean }) {
  return useApiQuery<OnboardingProgress>(ONBOARDING_PROGRESS_KEY, '/onboarding/progress', options);
}

/** GET /onboarding/prefill: the legal entity's name and street for the "Lokal" step. */
export function useOnboardingPrefill(options?: { enabled?: boolean }) {
  return useApiQuery<OnboardingPrefill>(['onboarding', 'prefill'], '/onboarding/prefill', options);
}

/**
 * POST /onboarding/steps/:key. Progress is refetched when the call settles, success or not: a 409
 * ("already set", "menu already exists") means the server's state moved, and the wizard must show
 * what the server now says rather than what this tab believed.
 */
export function useOnboardingStep<TResult = unknown>(key: Exclude<OnboardingStepKey, 'connect'>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiClient.post<TResult>(`/onboarding/steps/${key}`, body),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ONBOARDING_PROGRESS_KEY }),
  });
}

/** POST /onboarding/steps/:key/skip returns the refreshed progress; "location" is refused (400). */
export function useSkipOnboardingStep() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (key: OnboardingStepKey) =>
      apiClient.post<OnboardingProgress>(`/onboarding/steps/${key}/skip`, {}),
    onSuccess: (progress) => queryClient.setQueryData(ONBOARDING_PROGRESS_KEY, progress),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ONBOARDING_PROGRESS_KEY }),
  });
}
