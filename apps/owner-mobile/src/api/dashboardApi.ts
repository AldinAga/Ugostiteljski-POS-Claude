import { apiClient } from './client';
import { DashboardStats, RestaurantListItem } from '../types';

export interface ActivityItem {
  id: string;
  type: 'order' | 'payment' | 'alert' | 'review';
  title: string;
  description: string;
  timestamp: string;
  restaurantId?: string;
}

export interface OwnerDashboardResponse {
  stats: DashboardStats;
  restaurants: RestaurantListItem[];
  recentActivity: ActivityItem[];
}

/**
 * Dashboard API for owner-level analytics across all restaurants.
 * Falls back to realistic mock data in __DEV__ when backend is unavailable.
 */
export const dashboardApi = {
  getOwnerDashboard: async (): Promise<OwnerDashboardResponse> => {
    try {
      return await apiClient.get<OwnerDashboardResponse>('/owner/dashboard');
    } catch (error) {
      if (__DEV__) {
        console.warn('Dashboard API unavailable, using mock data:', error);
        // Simulate network latency
        await new Promise((r) => setTimeout(r, 400));
        return getMockDashboard();
      }
      throw error;
    }
  },

  getRestaurantDashboard: (restaurantId: string) =>
    apiClient.get<DashboardStats>(`/restaurants/${restaurantId}/dashboard`),

  getRevenueSeries: (params: { from: string; to: string; restaurantId?: string }) =>
    apiClient.get<Array<{ date: string; revenue: number; orders: number }>>(
      '/owner/analytics/revenue',
      { params }
    ),
};

function getMockDashboard(): OwnerDashboardResponse {
  return {
    stats: {
      totalRevenue: 125000,
      ordersToday: 47,
      activeTables: { active: 8, total: 35 },
      averageRating: 4.6,
      revenueChange: '+12%',
      ordersChange: '+8%',
      ratingChange: '+0.2',
    },
    restaurants: [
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
    ],
    recentActivity: [
      {
        id: 'a1',
        type: 'order',
        title: 'Nova porudzbina #1247',
        description: 'Restoran "Kod Milana" - 4.850 RSD',
        timestamp: new Date(Date.now() - 5 * 60000).toISOString(),
        restaurantId: '1',
      },
      {
        id: 'a2',
        type: 'payment',
        title: 'Uplata primljena',
        description: 'Pizzeria "Bella Napoli" - 12.300 RSD',
        timestamp: new Date(Date.now() - 15 * 60000).toISOString(),
        restaurantId: '2',
      },
      {
        id: 'a3',
        type: 'review',
        title: 'Nova ocena 5*',
        description: 'Restoran "Kod Milana" - "Odlicna usluga!"',
        timestamp: new Date(Date.now() - 45 * 60000).toISOString(),
        restaurantId: '1',
      },
    ],
  };
}

export default dashboardApi;
