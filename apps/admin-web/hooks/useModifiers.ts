import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type {
  CreateModifierGroupInput,
  Modifier,
  ModifierGroup,
  ModifierInput,
  UpdateModifierGroupInput,
  UpdateModifierInput,
} from '@/types/modifiers';

// Ključ počinje sa 'catalog' pa ga invalidateCatalog iz useApi takođe osvežava;
// proizvodi nose dodeljene grupe, zato se osvežava ceo katalog.
const KEY = ['catalog', 'modifier-groups'];

function useRefresh() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: ['catalog'] });
}

export function useModifierGroups(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: KEY,
    queryFn: () => apiClient.get<ModifierGroup[]>('/catalog/modifier-groups'),
    enabled: options?.enabled ?? true,
  });
}

export function useCreateModifierGroup() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (data: CreateModifierGroupInput) =>
      apiClient.post<ModifierGroup>('/catalog/modifier-groups', data),
    onSuccess: refresh,
  });
}

export function useUpdateModifierGroup() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: UpdateModifierGroupInput }) =>
      apiClient.patch<ModifierGroup>(`/catalog/modifier-groups/${id}`, data),
    onSuccess: refresh,
  });
}

export function useDeleteModifierGroup() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (id: string) => apiClient.delete<void>(`/catalog/modifier-groups/${id}`),
    onSuccess: refresh,
  });
}

export function useAddModifier() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ groupId, data }: { groupId: string; data: ModifierInput }) =>
      apiClient.post<Modifier>(`/catalog/modifier-groups/${groupId}/modifiers`, data),
    onSuccess: refresh,
  });
}

export function useUpdateModifier() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: UpdateModifierInput }) =>
      apiClient.patch<Modifier>(`/catalog/modifiers/${id}`, data),
    onSuccess: refresh,
  });
}

export function useDeleteModifier() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (id: string) => apiClient.delete<void>(`/catalog/modifiers/${id}`),
    onSuccess: refresh,
  });
}

/** Dodela/skidanje grupa jednom proizvodu; oba poziva su idempotentna. */
export function useSyncProductModifierGroups() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: async ({
      productId,
      add,
      remove,
    }: {
      productId: string;
      add: string[];
      remove: string[];
    }) => {
      for (const g of remove)
        await apiClient.delete<void>(`/catalog/products/${productId}/modifier-groups/${g}`);
      for (const g of add)
        await apiClient.post<unknown>(`/catalog/products/${productId}/modifier-groups/${g}`, {});
    },
    onSuccess: refresh,
  });
}
