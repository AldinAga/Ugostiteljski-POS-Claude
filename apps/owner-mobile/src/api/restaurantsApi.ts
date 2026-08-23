import { apiClient } from './client';
import { Restaurant, RestaurantListItem, DashboardStats, PaginatedResponse } from '../types';

export interface RestaurantQuery {
  page?: number;
  pageSize?: number;
  status?: 'active' | 'inactive' | 'suspended';
  search?: string;
}

const MOCK_RESTAURANTS: RestaurantListItem[] = [
  {
    id: '1',
    name: 'Restoran "Kod Milana"',
    address: 'Knez Mihailova 15, Beograd',
    status: 'active',
    tablesCount: 12,
    todayRevenue: 45000,
  },
  {
    id: '2',
    name: 'Pizzeria "Bella Napoli"',
    address: 'Bulevar Oslobodjenja 42, Novi Sad',
    status: 'active',
    tablesCount: 8,
    todayRevenue: 32000,
  },
  {
    id: '3',
    name: 'Kafana "Stara Srbija"',
    address: 'Skadarska 28, Beograd',
    status: 'inactive',
    tablesCount: 15,
    todayRevenue: 0,
  },
];

/**
 * Restaurants API for owner mobile.
 * Falls back to mock list in __DEV__ when backend is unavailable.
 */
export const restaurantsApi = {
  list: async (query?: RestaurantQuery): Promise<PaginatedResponse<RestaurantListItem>> => {
    try {
      return await apiClient.get<PaginatedResponse<RestaurantListItem>>('/restaurants', {
        params: query as Record<string, unknown>,
      });
    } catch (error) {
      if (__DEV__) {
        console.warn('Restaurants API unavailable, using mock data:', error);
        await new Promise((r) => setTimeout(r, 300));
        let items = [...MOCK_RESTAURANTS];
        if (query?.status) {
          items = items.filter((r) => r.status === query.status);
        }
        if (query?.search) {
          const q = query.search.toLowerCase();
          items = items.filter(
            (r) => r.name.toLowerCase().includes(q) || r.address.toLowerCase().includes(q)
          );
        }
        return {
          items,
          total: items.length,
          page: query?.page ?? 1,
          pageSize: query?.pageSize ?? 20,
          totalPages: 1,
        };
      }
      throw error;
    }
  },

  get: async (id: string): Promise<Restaurant> => {
    try {
      return await apiClient.get<Restaurant>(`/restaurants/${id}`);
    } catch (error) {
      if (__DEV__) {
        const found = MOCK_RESTAURANTS.find((r) => r.id === id);
        if (found) {
          return {
            ...found,
            phone: '+381 11 123 4567',
            createdAt: new Date().toISOString(),
          };
        }
      }
      throw error;
    }
  },

  getDashboardStats: (restaurantId: string) =>
    apiClient.get<DashboardStats>(`/restaurants/${restaurantId}/dashboard-stats`),

  getTodayRevenue: (restaurantId: string) =>
    apiClient.get<{ revenue: number; ordersCount: number }>(
      `/restaurants/${restaurantId}/today-revenue`
    ),
};

export default restaurantsApi;
