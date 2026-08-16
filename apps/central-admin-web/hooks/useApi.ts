import {
  useQuery,
  useMutation,
  useQueryClient,
  QueryKey,
} from '@tanstack/react-query';
import { centralApiClient } from '@/api/client';
import type {
  AuditEvent,
  Device,
  EntitlementRevisionSummary,
  HealthSummary,
  Location,
  ModuleCatalogItem,
  ModuleOverrideView,
  NotificationItem,
  PaginatedResponse,
  Plan,
  Subscription,
  SupportNote,
  SupportTicket,
  Tenant,
} from '@/types';

const STALE_TIME = 30_000;

function toPaginated<T>(items: T[]): PaginatedResponse<T> {
  return { data: items, total: items.length, page: 1, pageSize: items.length, totalPages: 1 };
}

export function useHealthSummary() {
  return useQuery<HealthSummary>({
    queryKey: ['health', 'summary'],
    queryFn: () => centralApiClient.getHealthSummary(),
    staleTime: STALE_TIME,
  });
}

export function useTenants(q?: string) {
  return useQuery<PaginatedResponse<Tenant>>({
    queryKey: ['tenants', 'list', q ?? ''],
    queryFn: async () => {
      const result = await centralApiClient.listTenants(q);
      // Mock returns PaginatedResponse, real API returns PaginatedResponse
      return result;
    },
    staleTime: STALE_TIME,
  });
}

export function useTenant(id: string) {
  return useQuery<Tenant | undefined>({
    queryKey: ['tenants', 'detail', id],
    queryFn: () => centralApiClient.getTenant(id),
    enabled: !!id,
    staleTime: STALE_TIME,
  });
}

export function useLocations(tenantId?: string) {
  return useQuery<PaginatedResponse<Location>>({
    queryKey: ['locations', 'list', tenantId ?? ''],
    queryFn: () => centralApiClient.listLocations(tenantId),
    staleTime: STALE_TIME,
  });
}

export function usePlans() {
  return useQuery<PaginatedResponse<Plan>>({
    queryKey: ['plans', 'list'],
    queryFn: () => centralApiClient.listPlans(),
    staleTime: STALE_TIME,
  });
}

export function useSubscriptions() {
  return useQuery<PaginatedResponse<Subscription>>({
    queryKey: ['subscriptions', 'list'],
    queryFn: () => centralApiClient.listSubscriptions(),
    staleTime: STALE_TIME,
  });
}

export function useModules() {
  return useQuery<PaginatedResponse<ModuleCatalogItem>>({
    queryKey: ['modules', 'list'],
    queryFn: () => centralApiClient.listModules(),
    staleTime: STALE_TIME,
  });
}

export function useTenantModules(tenantId: string) {
  return useQuery<ModuleOverrideView[]>({
    queryKey: ['tenants', tenantId, 'modules'],
    queryFn: () => centralApiClient.getTenantModules(tenantId),
    enabled: !!tenantId,
    staleTime: STALE_TIME,
  });
}

export function useEntitlements() {
  return useQuery<PaginatedResponse<EntitlementRevisionSummary>>({
    queryKey: ['entitlements', 'list'],
    queryFn: () => centralApiClient.listEntitlements(),
    staleTime: STALE_TIME,
  });
}

export function useDevices(tenantId?: string) {
  return useQuery<PaginatedResponse<Device>>({
    queryKey: ['devices', 'list', tenantId ?? ''],
    queryFn: () => centralApiClient.listDevices(tenantId),
    staleTime: STALE_TIME,
  });
}

export function useNotifications() {
  return useQuery<PaginatedResponse<NotificationItem>>({
    queryKey: ['notifications', 'list'],
    queryFn: () => centralApiClient.listNotifications(),
    staleTime: STALE_TIME,
  });
}

export function useSupportTickets() {
  return useQuery<PaginatedResponse<SupportTicket>>({
    queryKey: ['support', 'tickets'],
    queryFn: () => centralApiClient.listSupportTickets(),
    staleTime: STALE_TIME,
  });
}

export function useSupportNotes(tenantId?: string) {
  return useQuery<SupportNote[]>({
    queryKey: ['support', 'notes', tenantId ?? ''],
    queryFn: () => centralApiClient.listSupportNotes(tenantId),
    staleTime: STALE_TIME,
  });
}

export function useAudit(tenantId?: string) {
  return useQuery<PaginatedResponse<AuditEvent>>({
    queryKey: ['audit', 'list', tenantId ?? ''],
    queryFn: () => centralApiClient.listAudit(tenantId),
    staleTime: STALE_TIME,
  });
}

/** Generic mutation helper */
export function useApiMutation<TData, TVariables>(
  queryKey: QueryKey,
  mutationFn: (vars: TVariables) => Promise<TData>
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey });
    },
  });
}