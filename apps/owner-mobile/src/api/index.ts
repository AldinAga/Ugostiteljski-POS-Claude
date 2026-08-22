export { apiClient, type ApiRequestConfig } from './client';
export {
  authApi,
  TenantNotConfiguredError,
  type LoginInput,
  type LoginResponse,
  type LoginApiResponse,
} from './authApi';
export { dashboardApi, type OwnerDashboardResponse, type ActivityItem } from './dashboardApi';
export { restaurantsApi, type RestaurantQuery } from './restaurantsApi';
