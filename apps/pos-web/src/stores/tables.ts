import { create } from 'zustand';
import { apiClient } from '@/api/client';
import { extractErrorMessage } from '@/utils/errors';
import { licenceLockOf } from '@/utils/licenceLock';
import { cacheFloorPlan, cachedFloorPlan } from '@/utils/venueCache';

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
  // (settings.shape), same as admin-web's floor-plan editor writes it.
  settings?: { shape?: TableShape } & Record<string, unknown>;
  isActive: boolean;
}

interface TablesState {
  areas: Area[];
  tables: VenueTable[];
  isLoading: boolean;
  error: string | null;
  loaded: boolean;
  /**
   * The plan on screen is the cached one, shown because a locked licence refused the live read.
   * Its table statuses are as old as the last good load: nothing may be decided from them.
   */
  fromCache: boolean;
  fetchTables: (locationId: string) => Promise<void>;
}

export const useTablesStore = create<TablesState>((set, get) => ({
  areas: [],
  tables: [],
  isLoading: false,
  error: null,
  loaded: false,
  fromCache: false,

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

      const tables = tablesByArea.flat();
      cacheFloorPlan(locationId, activeAreas, tables);
      set({
        areas: activeAreas,
        tables,
        isLoading: false,
        loaded: true,
        fromCache: false,
      });
    } catch (err) {
      // A locked licence refuses these reads (402) while a bill may still be open on a table, so
      // the cashier needs the plan to reach it. The cached plan's table STATUS is as old as its
      // last good load: the order screen looks the bill up on the gateway, not from this status.
      const cached = licenceLockOf(err) ? cachedFloorPlan<Area, VenueTable>(locationId) : null;
      if (cached) {
        set({
          areas: cached.areas,
          tables: cached.tables,
          isLoading: false,
          loaded: true,
          fromCache: true,
        });
        return;
      }
      set({
        isLoading: false,
        error: extractErrorMessage(err, 'Neuspešno učitavanje stolova.'),
      });
    }
  },
}));
