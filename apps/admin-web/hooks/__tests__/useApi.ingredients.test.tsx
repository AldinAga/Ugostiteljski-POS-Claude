import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useUpsertProductIngredients } from '../useApi';
import type { ProductIngredientDto, UpsertProductIngredientsDto } from '@/types';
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

beforeEach(() => {
  vi.clearAllMocks();
});

// InventoryController.upsertProductIngredients reads `{ ingredients: [{ ingredientId, quantity }] }`
// from an inline body type. The admin type used to name the fields inventoryProductId and
// quantityPerUnit and to carry tenantId/productId, so a caller written against it would have sent
// a body the service silently reads as undefined ingredients.
describe('useUpsertProductIngredients wire contract', () => {
  it('sends only { ingredients: [{ ingredientId, quantity }] } in the body', async () => {
    (apiClient.put as ReturnType<typeof vi.fn>).mockResolvedValue({ data: {} });
    const data: UpsertProductIngredientsDto = {
      ingredients: [{ ingredientId: 'inv-1', quantity: 2.5 }],
    };
    const { result } = renderHook(() => useUpsertProductIngredients(), { wrapper });
    result.current.mutate({ productId: 'p-1', tenantId: 't 1', data });
    await waitFor(() => expect(apiClient.put).toHaveBeenCalledTimes(1));
    expect(apiClient.put).toHaveBeenCalledWith(
      '/inventory/products/p-1/ingredients?tenantId=t%201',
      {
        ingredients: [{ ingredientId: 'inv-1', quantity: 2.5 }],
      }
    );
  });

  it('rejects the old field names at compile time', () => {
    // @ts-expect-error the server reads ingredientId, not inventoryProductId
    const old: ProductIngredientDto = { inventoryProductId: 'inv-1', quantity: 1 };
    // @ts-expect-error the server reads quantity, not quantityPerUnit
    const old2: ProductIngredientDto = { ingredientId: 'inv-1', quantityPerUnit: 1 };
    // @ts-expect-error tenant goes in the query string, not the body
    const old3: UpsertProductIngredientsDto = { tenantId: 't', ingredients: [] };
    expect([old, old2, old3]).toHaveLength(3);
  });
});
