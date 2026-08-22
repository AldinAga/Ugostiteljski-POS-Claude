import { useCallback } from 'react';
import { restaurantsApi } from '../api/restaurantsApi';
import { RestaurantListItem } from '../types';
import { useResource } from './useResource';

/**
 * Location list for the analytics/alert filters.
 *
 * owner-mobile's "restaurant" IS a cloud-api location — OwnerService.
 * listRestaurants is a thin wrapper over LocationService.findByTenant, and the
 * `id` it returns is the `locations.id` that `/analytics/*` requires as its
 * mandatory `locationId` UUID. So there is no separate locations endpoint to
 * call and no id translation to do.
 */
export function useLocations() {
  const load = useCallback(async (): Promise<RestaurantListItem[]> => {
    const result = await restaurantsApi.list({ pageSize: 100 });
    return result.items;
  }, []);

  return useResource<RestaurantListItem[]>({
    key: 'locations',
    load,
    errorMessage: 'Nije moguce ucitati listu lokacija.',
  });
}
