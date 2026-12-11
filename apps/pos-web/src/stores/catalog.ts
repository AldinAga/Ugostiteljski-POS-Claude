import { create } from 'zustand';
import { apiClient } from '@/api/client';
import { getActiveTenantId } from '@/utils/tenant';
import { extractErrorMessage } from '@/utils/errors';

export interface Category {
  id: string;
  name: string;
  displayOrder: number;
  color?: string | null;
  icon?: string | null;
  isActive: boolean;
}

/** A product's modifier group as sent by GET /catalog/products (cloud-api attachModifierGroups). */
export interface ProductModifierGroup {
  id: string;
  name: string;
  minSelect: number;
  /** null = unlimited (no upper bound); minSelect still applies. */
  maxSelect: number | null;
  isRequired: boolean;
  displayOrder: number;
  modifiers: Array<{
    id: string;
    name: string;
    priceDeltaMinor: number;
    isDefault: boolean;
    displayOrder: number;
  }>;
}

export interface Product {
  id: string;
  categoryId: string | null;
  name: string;
  basePriceMinor: number;
  currency: string;
  isActive: boolean;
  displayOrder: number;
  imageUrl?: string | null;
  /**
   * The station code the cloud routes this product's items to (products.kitchen_station; the
   * product row is returned as-is). Null for a product nobody prepares (e.g. bottled goods).
   */
  kitchenStation?: string | null;
  modifierGroups?: ProductModifierGroup[];
}

interface ProductsPage {
  data: Product[];
  meta: { page: number; limit: number; total: number };
}

interface CatalogState {
  categories: Category[];
  products: Product[];
  isLoading: boolean;
  error: string | null;
  loaded: boolean;
  fetchCatalog: () => Promise<void>;
}

export const useCatalogStore = create<CatalogState>((set, get) => ({
  categories: [],
  products: [],
  isLoading: false,
  error: null,
  loaded: false,

  fetchCatalog: async () => {
    if (get().isLoading) return;
    const tenantId = getActiveTenantId();
    if (!tenantId) {
      set({
        error:
          'Terminal nije povezan sa restoranom. Zatražite odobrenje; vlasnik ga odobri u Upravljanju lokalom → Povezivanje restorana.',
        isLoading: false,
      });
      return;
    }

    set({ isLoading: true, error: null });
    try {
      // No tenantId in params: the server reads the authenticated tenant from
      // the request. apiClient's interceptor already sends it as the
      // x-tenant-id header on every call (see api/client.ts); this was a
      // redundant second copy. The guard above still protects a terminal
      // that has no tenant (neither paired nor built) from firing a request at all.
      const [categories, productsPage] = await Promise.all([
        apiClient.get<Category[]>('/catalog/categories', {
          params: { activeOnly: 'true' },
        }),
        apiClient.get<ProductsPage>('/catalog/products', {
          params: { activeOnly: 'true', limit: 500 },
        }),
      ]);
      set({
        categories,
        products: productsPage.data,
        isLoading: false,
        loaded: true,
        error: null,
      });
    } catch (err) {
      set({
        isLoading: false,
        error: extractErrorMessage(err, 'Neuspešno učitavanje kataloga.'),
      });
    }
  },
}));
