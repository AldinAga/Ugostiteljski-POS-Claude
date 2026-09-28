import { apiClient } from './client';
import { RestaurantListItem, PaginatedResponse } from '../types';

export interface RestaurantQuery {
  page?: number;
  pageSize?: number;
  status?: 'active' | 'inactive' | 'suspended';
  search?: string;
}

/**
 * Restaurants API for owner mobile. No mock fallback: a failing call
 * propagates so the screen shows an honest error instead of invented venues.
 */
export const restaurantsApi = {
  list: (query?: RestaurantQuery): Promise<PaginatedResponse<RestaurantListItem>> =>
    apiClient.get<PaginatedResponse<RestaurantListItem>>('/restaurants', {
      params: query as Record<string, unknown>,
    }),
};

export default restaurantsApi;
