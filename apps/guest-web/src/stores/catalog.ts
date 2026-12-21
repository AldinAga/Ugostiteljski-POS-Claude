import { create } from 'zustand';
import { apiClient } from '@/api/client';
import { isServiceUnavailable } from '@/api/unavailable';
import { t, type MessageKey } from '@/i18n';

export interface Category {
  id: string;
  name: string;
  displayOrder: number;
  color?: string | null;
  icon?: string | null;
  isActive: boolean;
}

/** A product's modifier group as sent by GET /catalog/products. */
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
  /** Legacy single-language description; fallback when no per-language text exists. */
  description?: string | null;
  descriptions?: { sr?: string; en?: string; de?: string };
  /** Codes the dish contains / may contain traces of. Only meaningful when allergensDeclared. */
  allergens?: string[];
  allergenTraces?: string[];
  /** false or absent = the owner never declared: UI shows "unknown", never "contains none". */
  allergensDeclared?: boolean;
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
  /** Lets the view re-translate the error after a language switch. */
  errorKey: MessageKey | null;
  loaded: boolean;
  /** Module off or licence lapsed (see isServiceUnavailable): show the notice, do not retry. */
  unavailable: boolean;
  fetchCatalog: () => Promise<void>;
}

export const useCatalogStore = create<CatalogState>((set, get) => ({
  categories: [],
  products: [],
  isLoading: false,
  error: null,
  errorKey: null,
  loaded: false,
  unavailable: false,

  fetchCatalog: async () => {
    if (get().isLoading) return;
    set({ isLoading: true, error: null, errorKey: null, unavailable: false });
    try {
      const [categories, productsPage] = await Promise.all([
        apiClient.get<Category[]>('/catalog/categories', { params: { activeOnly: 'true' } }),
        apiClient.get<ProductsPage>('/catalog/products', {
          params: { activeOnly: 'true', limit: 500 },
        }),
      ]);
      set({ categories, products: productsPage.data, isLoading: false, loaded: true });
    } catch (err) {
      // Module off / licence lapsed: a full-page notice, not a retryable error banner.
      if (isServiceUnavailable(err)) {
        set({ isLoading: false, unavailable: true });
        return;
      }
      // Axios's own message is English and not for guests; show the translated generic one.
      set({ isLoading: false, error: t('menu.loadFailed'), errorKey: 'menu.loadFailed' });
    }
  },
}));
