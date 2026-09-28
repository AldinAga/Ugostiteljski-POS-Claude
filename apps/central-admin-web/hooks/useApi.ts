import {
  useInfiniteQuery,
  useQuery,
  useMutation,
  useQueryClient,
  QueryKey,
} from '@tanstack/react-query';
import { centralApiClient } from '@/api/client';
import { clampPage, clampPageSize, LIST_PAGE_SIZE, type PaginationParams } from '@/lib/pagination';
import type { CrashReportApp, CrashReportListResponse } from '@pos/contracts';
import type {
  AuditEvent,
  DemoCredentials,
  DemoTenant,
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

/**
 * Pagination-aware list hooks.
 *
 * `page`/`pageSize` are part of the query key, so changing the page is a real
 * refetch of a different key rather than a `refetch()` of page 1. They are
 * clamped here (and again in the client) to the bounds cloud-api's
 * `CentralPaginationQueryDto` enforces — `@IsInt @Min(1)` on page,
 * `@IsInt @Min(1) @Max(200)` on pageSize — so the UI cannot drive a 400.
 * `placeholderData` keeps the previous page's rows on screen during the
 * transition instead of flashing the empty state.
 */
function paginationKey(params: PaginationParams = {}): [number, number] {
  return [clampPage(params.page), clampPageSize(params.pageSize)];
}

export function useTenants(q?: string, params: PaginationParams = {}) {
  const [page, pageSize] = paginationKey(params);
  return useQuery<PaginatedResponse<Tenant>>({
    queryKey: ['tenants', 'list', q ?? '', page, pageSize],
    queryFn: () => centralApiClient.listTenants(q, { page, pageSize }),
    placeholderData: (previous) => previous,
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

export function useUpdateTenantTechnicalStatus() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      technicalStatus,
    }: {
      id: string;
      technicalStatus: Tenant['technicalStatus'];
    }) => centralApiClient.updateTenantStatus(id, { technicalStatus }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['tenants'] }),
  });
}

export function useLocations(tenantId?: string, q?: string, params: PaginationParams = {}) {
  const [page, pageSize] = paginationKey(params);
  return useQuery<PaginatedResponse<Location>>({
    queryKey: ['locations', 'list', tenantId ?? '', q ?? '', page, pageSize],
    queryFn: () => centralApiClient.listLocations(tenantId, q, { page, pageSize }),
    placeholderData: (previous) => previous,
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

export function useSubscriptions(params: PaginationParams = {}) {
  const [page, pageSize] = paginationKey(params);
  return useQuery<PaginatedResponse<Subscription>>({
    queryKey: ['subscriptions', 'list', page, pageSize],
    queryFn: () => centralApiClient.listSubscriptions({ page, pageSize }),
    placeholderData: (previous) => previous,
    staleTime: STALE_TIME,
  });
}

/**
 * Subscription management mutations (Pretplate table row actions) — plan change,
 * suspend/reactivate, renew, cancel-at-period-end. All hit `/central/subscriptions/:id/*`,
 * which re-issue a signed entitlement snapshot server-side, so invalidating the
 * subscriptions list is enough for the UI to reflect the new state.
 */
export function useChangeSubscriptionPlan() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, planId }: { id: string; planId: string }) =>
      centralApiClient.patch<Subscription>(`/subscriptions/${id}/plan`, { planId }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['subscriptions'] }),
  });
}

export function useSuspendSubscription() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      centralApiClient.post<Subscription>(`/subscriptions/${id}/suspend`, {}),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['subscriptions'] }),
  });
}

export function useReactivateSubscription() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      centralApiClient.post<Subscription>(`/subscriptions/${id}/reactivate`, {}),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['subscriptions'] }),
  });
}

export function useRenewSubscription() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, periodEnd }: { id: string; periodEnd: string }) =>
      centralApiClient.post<Subscription>(`/subscriptions/${id}/renew`, { periodEnd }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['subscriptions'] }),
  });
}

export function useCancelSubscription() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      centralApiClient.post<Subscription>(`/subscriptions/${id}/cancel`, {}),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['subscriptions'] }),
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

export function useEntitlements(params: PaginationParams = {}) {
  const [page, pageSize] = paginationKey(params);
  return useQuery<PaginatedResponse<EntitlementRevisionSummary>>({
    queryKey: ['entitlements', 'list', page, pageSize],
    queryFn: () => centralApiClient.listEntitlements({ page, pageSize }),
    placeholderData: (previous) => previous,
    staleTime: STALE_TIME,
  });
}

export function useDevices(tenantId?: string, params: PaginationParams = {}) {
  const [page, pageSize] = paginationKey(params);
  return useQuery<PaginatedResponse<Device>>({
    queryKey: ['devices', 'list', tenantId ?? '', page, pageSize],
    queryFn: () => centralApiClient.listDevices(tenantId, { page, pageSize }),
    placeholderData: (previous) => previous,
    staleTime: STALE_TIME,
  });
}

/** ADR-0021 — move a device between rollout cohorts. */
export function useSetDeviceUpdateChannel() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, channel }: { id: string; channel: import('@/types').DeviceUpdateChannel }) =>
      centralApiClient.patch<Device>(`/devices/${id}/channel`, { channel }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['devices'] }),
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

export function useAudit(tenantId?: string, q?: string, params: PaginationParams = {}) {
  const [page, pageSize] = paginationKey(params);
  return useQuery<PaginatedResponse<AuditEvent>>({
    queryKey: ['audit', 'list', tenantId ?? '', q ?? '', page, pageSize],
    queryFn: () => centralApiClient.listAudit(tenantId, q, { page, pageSize }),
    placeholderData: (previous) => previous,
    staleTime: STALE_TIME,
  });
}

export interface CrashReportFilters {
  app?: CrashReportApp;
  from?: string;
  to?: string;
}

/**
 * `GET /central/crash-reports` — keyset-paginated, so this is `useInfiniteQuery`
 * (each `pageParam` is the opaque `cursor` string, not a page number). Changing a
 * filter changes the query key, so the accumulated pages are dropped and browsing
 * starts over from the first page — there is no client-side notion of "page 4 of
 * the old filter" to preserve.
 */
export function useCrashReports(filters: CrashReportFilters = {}) {
  return useInfiniteQuery<CrashReportListResponse>({
    queryKey: ['crash-reports', 'list', filters.app ?? '', filters.from ?? '', filters.to ?? ''],
    queryFn: ({ pageParam }) =>
      centralApiClient.listCrashReports({
        app: filters.app,
        from: filters.from,
        to: filters.to,
        cursor: pageParam as string | undefined,
        limit: LIST_PAGE_SIZE,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.pagination.next_cursor,
    staleTime: STALE_TIME,
  });
}

export function useCrashReport(id: string) {
  return useQuery({
    queryKey: ['crash-reports', 'detail', id],
    queryFn: () => centralApiClient.getCrashReport(id),
    enabled: !!id,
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

// ============================================
// Login background (admin-web + central-admin-web login screen)
// ============================================

export type LoginBackgroundMode = 'image' | 'slideshow' | 'youtube';

export interface LoginBackgroundConfig {
  mode: LoginBackgroundMode;
  images: string[];
  youtubeVideoId: string | null;
  youtubeStartSeconds: number;
  youtubeEndSeconds: number | null;
  youtubeLoop: boolean;
  youtubeControls: boolean;
  youtubeMuted: boolean;
  youtubeAutoplay: boolean;
}

export interface UpdateLoginBackgroundInput {
  mode: LoginBackgroundMode;
  images?: string[];
  youtubeVideoId?: string;
  youtubeStartSeconds?: number;
  youtubeEndSeconds?: number;
  youtubeLoop?: boolean;
  youtubeControls?: boolean;
  youtubeMuted?: boolean;
  youtubeAutoplay?: boolean;
}

/**
 * Reads via `/api/public/...` (see next.config.js), NOT `centralApiClient.get()` -- that
 * client's own proxy always prepends `/central`, which the genuinely-public GET route this
 * hits does not live under (see cloud-api's PlatformController doc comment). Writes DO go
 * through centralApiClient, since PUT/POST/DELETE live under the authenticated
 * `/central/platform/...` routes.
 */
export function useLoginBackground() {
  return useQuery<LoginBackgroundConfig>({
    queryKey: ['platform', 'login-background'],
    queryFn: async () => {
      const res = await fetch('/api/public/platform/login-background');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    staleTime: STALE_TIME,
  });
}

export function useUpdateLoginBackground() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: UpdateLoginBackgroundInput) =>
      centralApiClient.put<LoginBackgroundConfig>('/platform/login-background', data),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['platform', 'login-background'] }),
  });
}

export function useUploadLoginBackgroundImage() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (file: File) =>
      centralApiClient.postFile<LoginBackgroundConfig>('/platform/login-background/image', file),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['platform', 'login-background'] }),
  });
}

export function useRemoveLoginBackgroundImage() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (url: string) =>
      centralApiClient.delete<LoginBackgroundConfig>(
        `/platform/login-background/image?url=${encodeURIComponent(url)}`
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['platform', 'login-background'] }),
  });
}

// ============================================
// Cloudflare Turnstile config (Sigurnost settings section)
// ============================================

export interface TurnstileConfig {
  siteKey: string | null;
  hasSecretKey: boolean;
  killSwitchActive: boolean;
  killSwitchPath: string;
}

export interface UpdateTurnstileConfigInput {
  siteKey?: string;
  secretKey?: string;
}

/**
 * `centralApiClient.get('/platform/turnstile')` hits the authenticated
 * `/central/platform/turnstile` route (that client's proxy always prepends
 * `/central`) -- distinct from the public `GET /platform/turnstile` the login
 * screens read through `/api/public/...` / `/api/backend/...` (see
 * components/TurnstileWidget.tsx). This one also returns `hasSecretKey` and
 * kill-switch state, which the public route never does.
 */
export function useTurnstileConfig() {
  return useQuery<TurnstileConfig>({
    queryKey: ['platform', 'turnstile'],
    queryFn: () => centralApiClient.get<TurnstileConfig>('/platform/turnstile'),
    staleTime: STALE_TIME,
  });
}

export function useUpdateTurnstileConfig() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: UpdateTurnstileConfigInput) =>
      centralApiClient.put<TurnstileConfig>('/platform/turnstile', data),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['platform', 'turnstile'] }),
  });
}

export function useDemoTenants() {
  return useQuery<DemoTenant[]>({
    queryKey: ['demo-tenants'],
    queryFn: () => centralApiClient.listDemoTenants(),
    staleTime: STALE_TIME,
  });
}

/**
 * Credentials come back only as the mutation's return value; the caller holds
 * them in component state. They are never written into the query cache.
 */
function useDemoMutation<TArg, TResult>(fn: (arg: TArg) => Promise<TResult>) {
  const queryClient = useQueryClient();
  return useMutation<TResult, Error, TArg>({
    mutationFn: fn,
    // Drop the finished mutation (and its credential payload) from the mutation cache at once.
    gcTime: 0,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['demo-tenants'] });
      queryClient.invalidateQueries({ queryKey: ['tenants'] });
    },
  });
}

export const useCreateDemoTenant = () =>
  useDemoMutation<string | undefined, DemoCredentials>((name) =>
    centralApiClient.createDemoTenant(name)
  );
export const useResetDemoTenant = () =>
  useDemoMutation<string, DemoCredentials>((id) => centralApiClient.resetDemoTenant(id));
export const useDeleteDemoTenant = () =>
  useDemoMutation<string, void>((id) => centralApiClient.deleteDemoTenant(id));
