import { useCallback } from 'react';
import { apiClient } from '../api/client';
import { useResource } from './useResource';

export interface LocationOption {
  id: string;
  name: string;
}

/**
 * GET /locations (venue.view, core tenancy module) rather than /restaurants
 * (analytics module): the location list must exist on every plan, because the
 * cash screen works on Free. LocationController returns
 * LocationService.findByTenant's plain array.
 *
 * The id is the `locations.id` that /analytics/* and /payments/cash-sessions
 * take as `locationId`, so no translation is needed.
 */
export function useLocations() {
  const load = useCallback(async (): Promise<LocationOption[]> => {
    const rows = await apiClient.get<LocationOption[]>('/locations');
    return rows.map((l) => ({ id: l.id, name: l.name }));
  }, []);

  return useResource<LocationOption[]>({
    key: 'locations',
    load,
    errorMessage: 'Nije moguće učitati listu lokacija.',
  });
}
