import { create } from 'zustand';
import { apiClient } from '@/api/client';
import { extractErrorMessage } from '@/utils/errors';

export interface Area {
  id: string;
  locationId: string;
  name: string;
  code: string;
  displayOrder: number;
  isActive: boolean;
}

export type TableStatus =
  | 'available'
  | 'occupied'
  | 'reserved'
  | 'cleaning'
  | 'maintenance'
  | 'closed';

export type TableShape = 'round' | 'square' | 'rectangle';

export interface VenueTable {
  id: string;
  areaId: string;
  number: number;
  name: string | null;
  capacity: number;
  status: TableStatus;
  position: { x?: number; y?: number };
  // Not a real DB column -- rides in schema.tables' free-form `settings` jsonb
  // (settings.shape, settings.size), same as admin-web's floor-plan editor writes them.
  // size is in the editor's logical canvas units; absent means the shape's default.
  settings?: { shape?: TableShape; size?: { w: number; h: number } } & Record<string, unknown>;
  isActive: boolean;
}

interface TablesState {
  areas: Area[];
  tables: VenueTable[];
  isLoading: boolean;
  error: string | null;
  loaded: boolean;
  fetchTables: (locationId: string) => Promise<void>;
}

export const useTablesStore = create<TablesState>((set, get) => ({
  areas: [],
  tables: [],
  isLoading: false,
  error: null,
  loaded: false,

  fetchTables: async (locationId: string) => {
    if (get().isLoading) return;
    set({ isLoading: true, error: null });
    try {
      // /tables requires an areaId (TableController.findAll throws 400 without one), so
      // areas are fetched first and every active area's tables are fetched in parallel.
      const areas = await apiClient.get<Area[]>('/areas', { params: { locationId } });
      const activeAreas = areas
        .filter((area) => area.isActive)
        .sort((a, b) => a.displayOrder - b.displayOrder);

      const tablesByArea = await Promise.all(
        activeAreas.map((area) =>
          apiClient.get<VenueTable[]>('/tables', {
            params: { areaId: area.id, activeOnly: 'true' },
          })
        )
      );

      set({
        areas: activeAreas,
        tables: tablesByArea.flat(),
        isLoading: false,
        loaded: true,
      });
    } catch (err) {
      set({
        isLoading: false,
        error: extractErrorMessage(err, 'Neuspešno učitavanje stolova.'),
      });
    }
  },
}));
