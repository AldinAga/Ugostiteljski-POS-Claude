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

/** Mirrors LocationMetricsView in apps/cloud-api/src/modules/owner/owner.service.ts. */
export interface LocationMetrics {
  locationId: string;
  locationName: string;
  revenue: number;
  orderCount: number;
  averageTicket: number;
  revenueChangePct: string;
}

export interface OwnerDashboardResponse {
  stats: DashboardStats;
  restaurants: RestaurantListItem[];
  recentActivity: ActivityItem[];
  byLocation: LocationMetrics[];
}

/** Mirrors OwnerLiveView (GET /owner/live). */
export interface OwnerLiveResponse {
  generatedAt: string;
  locations: Array<{
    locationId: string;
    locationName: string;
    openTables: number;
    openGuestRequests: number;
  }>;
  totals: { openTables: number; openGuestRequests: number };
}

/**
 * No mock fallback: a failing call surfaces as an error (or the last good
 * snapshot via useResource), the same as every other API module here.
 */
export const dashboardApi = {
  getOwnerDashboard: () => apiClient.get<OwnerDashboardResponse>('/owner/dashboard'),
  getLive: (locationId?: string) =>
    apiClient.get<OwnerLiveResponse>('/owner/live', { params: locationId ? { locationId } : {} }),
};

export default dashboardApi;
