export { apiClient, type ApiRequestConfig } from './client';
export {
  authApi,
  type DiscoveredTenant,
  type LoginInput,
  type LoginResponse,
  type LoginApiResponse,
} from './authApi';
export { dashboardApi, type OwnerDashboardResponse, type ActivityItem } from './dashboardApi';
export { classifyApiError, type ApiErrorKind } from './apiErrors';
export { restaurantsApi, type RestaurantQuery } from './restaurantsApi';
export { brandingApi, type RestaurantBranding } from './brandingApi';
export {
  notificationsApi,
  NOTIFICATION_SEVERITIES,
  summarizeAlerts,
  sortAlerts,
  severityLabel,
  occurrenceLabel,
  isUnacknowledged,
  type NotificationFeedItem,
  type NotificationQuery,
  type NotificationSeverity,
  type NotificationStatus,
} from './notificationsApi';
export {
  analyticsApi,
  REPORT_TABS,
  RANGE_PRESETS,
  presetRange,
  toBusinessDate,
  totalDailySales,
  revenueShare,
  formatShare,
  type AnalyticsRange,
  type DailySalesRow,
  type SalesByItemRow,
  type SalesByEmployeeRow,
  type ReportTab,
} from './analyticsApi';
export {
  inventoryApi,
  normalizeReorderRows,
  sortReorderRows,
  summarizeReorder,
  stockUrgency,
  urgencyLabel,
  type ReorderReportRow,
  type NormalizedReorderRow,
  type Warehouse,
  type StockUrgency,
} from './inventoryApi';
