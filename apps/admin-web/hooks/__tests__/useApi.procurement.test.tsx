import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import * as hooks from '../useApi';
import {
  useCancelPurchaseOrder,
  useCompleteStockCount,
  usePostStockCount,
  usePostStockReceipt,
  useReceivePurchaseOrder,
  useSetStockCountLine,
  useSubmitPurchaseOrder,
  useUpdateInventoryProduct,
  useUpdateSupplier,
  useUpdateUnitOfMeasure,
  useUpdateWarehouse,
} from '../useApi';
import { apiClient } from '@/api/client';

vi.mock('@/api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

const patch = () => apiClient.patch as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
});

// Every route asserted below is declared @Patch on cloud-api's
// InventoryController. These hooks previously issued POST/PUT, which 404s in
// production — the verb itself is the regression this file guards.
describe('purchase order state transitions', () => {
  it('useSubmitPurchaseOrder PATCHes .../submit with tenantId in the query string', async () => {
    patch().mockResolvedValue({ id: 'po-1', status: 'submitted' });
    const { result } = renderHook(() => useSubmitPurchaseOrder(), { wrapper });
    result.current.mutate({ id: 'po-1', tenantId: 'tenant-1' });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiClient.patch).toHaveBeenCalledWith(
      '/inventory/purchase-orders/po-1/submit?tenantId=tenant-1',
      {}
    );
    expect(apiClient.post).not.toHaveBeenCalled();
    expect(apiClient.put).not.toHaveBeenCalled();
  });

  it('useReceivePurchaseOrder PATCHes .../receive and forwards the receipt body', async () => {
    patch().mockResolvedValue({ id: 'po-1', status: 'received' });
    const { result } = renderHook(() => useReceivePurchaseOrder(), { wrapper });
    const data = { warehouseId: 'wh-1', receivedByLine: { 'line-1': 2 } };
    result.current.mutate({ id: 'po-1', tenantId: 'tenant-1', data });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiClient.patch).toHaveBeenCalledWith(
      '/inventory/purchase-orders/po-1/receive?tenantId=tenant-1',
      data
    );
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('useCancelPurchaseOrder PATCHes .../cancel', async () => {
    patch().mockResolvedValue({ id: 'po-1', status: 'cancelled' });
    const { result } = renderHook(() => useCancelPurchaseOrder(), { wrapper });
    result.current.mutate({ id: 'po-1', tenantId: 'tenant-1' });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiClient.patch).toHaveBeenCalledWith(
      '/inventory/purchase-orders/po-1/cancel?tenantId=tenant-1',
      {}
    );
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  // InventoryController exposes submit/receive/cancel (plus the generic
  // PATCH :id for a status change) and nothing else — there is no /confirm.
  it('exposes no confirm hook, because cloud-api exposes no /confirm route', () => {
    expect('useConfirmPurchaseOrder' in hooks).toBe(false);
  });
});

describe('stock receipt and stock count transitions', () => {
  it('usePostStockReceipt PATCHes .../post', async () => {
    patch().mockResolvedValue({ id: 'sr-1', status: 'posted' });
    const { result } = renderHook(() => usePostStockReceipt(), { wrapper });
    result.current.mutate({ id: 'sr-1', tenantId: 'tenant-1' });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiClient.patch).toHaveBeenCalledWith(
      '/inventory/stock-receipts/sr-1/post?tenantId=tenant-1',
      {}
    );
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  // The route is `set-line`, not a `/lines` collection.
  it('useSetStockCountLine PATCHes .../set-line', async () => {
    patch().mockResolvedValue({ id: 'line-1' });
    const { result } = renderHook(() => useSetStockCountLine(), { wrapper });
    const data = { inventoryProductId: 'ip-1', countedQuantity: 3 };
    result.current.mutate({ id: 'sc-1', tenantId: 'tenant-1', data });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiClient.patch).toHaveBeenCalledWith(
      '/inventory/stock-counts/sc-1/set-line?tenantId=tenant-1',
      data
    );
  });

  it('useCompleteStockCount PATCHes .../complete', async () => {
    patch().mockResolvedValue({ id: 'sc-1', status: 'completed' });
    const { result } = renderHook(() => useCompleteStockCount(), { wrapper });
    result.current.mutate({ id: 'sc-1', tenantId: 'tenant-1' });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiClient.patch).toHaveBeenCalledWith(
      '/inventory/stock-counts/sc-1/complete?tenantId=tenant-1',
      {}
    );
  });

  it('usePostStockCount PATCHes .../post', async () => {
    patch().mockResolvedValue({ id: 'sc-1', status: 'posted' });
    const { result } = renderHook(() => usePostStockCount(), { wrapper });
    result.current.mutate({ id: 'sc-1', tenantId: 'tenant-1' });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiClient.patch).toHaveBeenCalledWith(
      '/inventory/stock-counts/sc-1/post?tenantId=tenant-1',
      {}
    );
  });
});

// The four master-data updates are @Patch('<collection>/:id') server-side; the
// client used PUT, which is not registered at all on those paths.
describe('master data updates use PATCH, not PUT', () => {
  const cases = [
    [
      'useUpdateUnitOfMeasure',
      useUpdateUnitOfMeasure,
      '/inventory/units-of-measure/x-1?tenantId=tenant-1',
    ],
    ['useUpdateWarehouse', useUpdateWarehouse, '/inventory/warehouses/x-1?tenantId=tenant-1'],
    ['useUpdateSupplier', useUpdateSupplier, '/inventory/suppliers/x-1?tenantId=tenant-1'],
    [
      'useUpdateInventoryProduct',
      useUpdateInventoryProduct,
      '/inventory/products/x-1?tenantId=tenant-1',
    ],
  ] as const;

  it.each(cases)('%s issues PATCH to %s', async (_name, useHook, expectedUrl) => {
    patch().mockResolvedValue({ id: 'x-1' });
    const { result } = renderHook(() => (useHook as () => any)(), { wrapper });
    result.current.mutate({ id: 'x-1', tenantId: 'tenant-1', data: { name: 'Novi naziv' } });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiClient.patch).toHaveBeenCalledWith(expectedUrl, { name: 'Novi naziv' });
    expect(apiClient.put).not.toHaveBeenCalled();
  });
});

// GET /inventory/levels is not a route on InventoryController; the hook that
// called it was removed rather than left to 404.
describe('removed phantom-route hooks', () => {
  it('does not export useInventoryLevels', () => {
    expect('useInventoryLevels' in hooks).toBe(false);
  });
});
