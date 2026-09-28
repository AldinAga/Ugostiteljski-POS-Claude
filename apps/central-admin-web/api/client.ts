import { ApiError } from '@/lib/api-error';
import { useMockApi } from '@/lib/env';
import {
  bootstrapSession,
  COOKIE_CAPABLE_HEADER,
  CSRF_HEADER,
  getCsrfToken,
  notifyUnauthorized,
  PROXIED_API_BASE,
} from '@/utils/sessionAuth';
import { buildListQuery, clampPage, clampPageSize, type PaginationParams } from '@/lib/pagination';
import {
  getModuleOverridesForTenant,
  MOCK_AUDIT,
  MOCK_DEVICES,
  MOCK_ENTITLEMENTS,
  MOCK_HEALTH,
  MOCK_LOCATIONS,
  MOCK_MODULES,
  MOCK_NOTIFICATIONS,
  MOCK_PLANS,
  MOCK_SUBSCRIPTIONS,
  MOCK_SUPPORT_NOTES,
  MOCK_SUPPORT_TICKETS,
  MOCK_TENANTS,
} from '@/lib/mock-data';
import { mockGetCrashReport, mockListCrashReports } from '@/lib/mock-crash-reports';
import type { CrashReportApp, CrashReportDetail, CrashReportListResponse } from '@pos/contracts';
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

function delay(ms = 200): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Mock-mode counterpart of the server-side slice. Clamps exactly like
 * `CentralPaginationQueryDto` + the services do, so mock and real mode agree on
 * page/pageSize/totalPages and the UI behaves identically against either.
 */
function paginate<T>(items: T[], params: PaginationParams = {}): PaginatedResponse<T> {
  const page = clampPage(params.page);
  const pageSize = clampPageSize(params.pageSize);
  const start = (page - 1) * pageSize;
  const data = items.slice(start, start + pageSize);
  return {
    data,
    total: items.length,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(items.length / pageSize)),
  };
}

class CentralApiClient {
  private baseUrl: string;

  constructor(baseUrl?: string) {
    this.baseUrl = baseUrl || PROXIED_API_BASE;
  }

  private async request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    const method = (options.method ?? 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      await bootstrapSession();
    }

    const headers = new Headers(options.headers);
    headers.set('Content-Type', 'application/json');
    headers.set(COOKIE_CAPABLE_HEADER, '1');
    const csrfToken = getCsrfToken();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && csrfToken) {
      headers.set(CSRF_HEADER, csrfToken);
    }

    // Only attach the JWT for real API calls — mock mode never hits the network,
    // and we don't want a stale token leaking into unrelated code paths.

    // Both failure modes below must stay distinguishable all the way up to the UI:
    // a rejected fetch (no response at all) is a *network* failure, while a non-2xx
    // response is a *server* answer whose status decides whether retrying, signing in
    // again, or nothing at all is the right advice. See lib/api-error.ts.
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${endpoint}`, {
        ...options,
        headers,
        credentials: 'include',
      });
    } catch (cause) {
      throw ApiError.network(endpoint, cause);
    }

    if (response.status === 401) notifyUnauthorized();

    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: null }));
      throw new ApiError(error?.message || `HTTP ${response.status}`, response.status, endpoint);
    }

    if (response.status === 204) return undefined as T;
    return response.json();
  }

  get<T>(endpoint: string) {
    return this.request<T>(endpoint, { method: 'GET' });
  }

  post<T>(endpoint: string, data: unknown) {
    return this.request<T>(endpoint, { method: 'POST', body: JSON.stringify(data) });
  }

  put<T>(endpoint: string, data: unknown) {
    return this.request<T>(endpoint, { method: 'PUT', body: JSON.stringify(data) });
  }

  patch<T>(endpoint: string, data: unknown) {
    return this.request<T>(endpoint, { method: 'PATCH', body: JSON.stringify(data) });
  }

  delete<T>(endpoint: string) {
    return this.request<T>(endpoint, { method: 'DELETE' });
  }

  /** Multipart file upload -- mirrors admin-web's apiClient.postFile(). No Content-Type set
   *  here so the browser adds its own multipart boundary; body is FormData, not JSON. */
  async postFile<T>(endpoint: string, file: File): Promise<T> {
    await bootstrapSession();
    const headers = new Headers();
    headers.set(COOKIE_CAPABLE_HEADER, '1');
    const csrfToken = getCsrfToken();
    if (csrfToken) headers.set(CSRF_HEADER, csrfToken);

    const body = new FormData();
    body.append('file', file);

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${endpoint}`, {
        method: 'POST',
        headers,
        body,
        credentials: 'include',
      });
    } catch (cause) {
      throw ApiError.network(endpoint, cause);
    }

    if (response.status === 401) notifyUnauthorized();
    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: null }));
      throw new ApiError(error?.message || `HTTP ${response.status}`, response.status, endpoint);
    }
    return response.json();
  }

  // ── Auth (real API only — mock login is handled by the auth store) ──────

  /**
   * POST /central/auth/login (via baseUrl `${API_URL}/central`).
   * Real response shape per apps/cloud-api CentralAuthController (Phase 8 MFA):
   *   - no MFA on the account: { token, expiresIn }
   *   - MFA enabled on the account: { mfaRequired: true, pendingToken, expiresIn } —
   *     the caller must then call verifyMfa(pendingToken, code) to get a real token.
   * No user profile (name/role/permissions) is returned by the API yet — callers must
   * GET /auth/me is the authoritative identity source after login succeeds.
   */
  async login(
    email: string,
    password: string,
    turnstileToken?: string
  ): Promise<
    | { token?: string; expiresIn: number; csrfToken?: string; mfaRequired?: false }
    | { mfaRequired: true; pendingToken: string; expiresIn: number }
  > {
    return this.post('/auth/login', {
      email,
      password,
      ...(turnstileToken ? { turnstileToken } : {}),
    });
  }

  /**
   * POST /central/auth/mfa/verify — step 2 of MFA login. Exchanges the
   * short-lived pendingToken from login() + a 6-digit TOTP code for a real
   * access token. This endpoint is itself rate-limited server-side (it's the
   * actual brute-force target once email+password alone isn't enough).
   */
  async verifyMfa(
    pendingToken: string,
    code: string
  ): Promise<{ token?: string; expiresIn: number; csrfToken?: string }> {
    return this.post<{ token?: string; expiresIn: number; csrfToken?: string }>(
      '/auth/mfa/verify',
      {
        pendingToken,
        code,
      }
    );
  }

  // ── Domain helpers (mock-aware) ──────────────────────────────────────────
  // NOTE: the real endpoints below assume the not-yet-landed central-admin module
  // exposes REST routes under `central/*` mirroring apps/cloud-api's central-auth
  // convention (@Controller('central/tenants') etc). If the other agent's routes
  // differ once merged, only the path strings here need to change — shapes are
  // mapped to the PaginatedResponse<T>/domain types in types/index.ts regardless.

  async getHealthSummary(): Promise<HealthSummary> {
    if (useMockApi()) {
      await delay();
      return MOCK_HEALTH;
    }
    return this.get<HealthSummary>('/health/summary');
  }

  /** GET /central/tenants — ListCentralTenantsDto: `page`, `pageSize`, `q`. */
  async listTenants(q?: string, params: PaginationParams = {}): Promise<PaginatedResponse<Tenant>> {
    if (useMockApi()) {
      await delay();
      let items = MOCK_TENANTS;
      if (q) {
        const s = q.toLowerCase();
        items = items.filter(
          (t) =>
            t.displayName.toLowerCase().includes(s) ||
            t.slug.toLowerCase().includes(s) ||
            t.legalName.toLowerCase().includes(s)
        );
      }
      return paginate(items, params);
    }
    return this.get<PaginatedResponse<Tenant>>(`/tenants${buildListQuery(params, { q })}`);
  }

  async getTenant(id: string): Promise<Tenant | undefined> {
    if (useMockApi()) {
      await delay();
      return MOCK_TENANTS.find((t) => t.id === id);
    }
    return this.get<Tenant>(`/tenants/${id}`);
  }

  /** Updates a tenant's subscriptionStatus/technicalStatus. Real route + payload shape unconfirmed. */
  async updateTenantStatus(
    id: string,
    patch: Partial<Pick<Tenant, 'subscriptionStatus' | 'technicalStatus'>>
  ): Promise<Tenant> {
    if (useMockApi()) {
      await delay();
      const tenant = MOCK_TENANTS.find((t) => t.id === id);
      if (!tenant) throw new Error(`Tenant ${id} not found`);
      Object.assign(tenant, patch, { updatedAt: new Date().toISOString() });
      return tenant;
    }
    return this.patch<Tenant>(`/tenants/${id}/status`, patch);
  }

  /**
   * GET /central/locations — ListCentralLocationsDto: `page`, `pageSize`, `tenantId`, `q`.
   * `q` is matched server-side over location name / tenant name / city across the WHOLE
   * table, so a hit on a later page is found from page 1 (the page must not filter the
   * rows it happens to be holding).
   */
  async listLocations(
    tenantId?: string,
    q?: string,
    params: PaginationParams = {}
  ): Promise<PaginatedResponse<Location>> {
    if (useMockApi()) {
      await delay();
      let items = tenantId ? MOCK_LOCATIONS.filter((l) => l.tenantId === tenantId) : MOCK_LOCATIONS;
      if (q) {
        const s = q.toLowerCase();
        items = items.filter(
          (l) =>
            l.displayName.toLowerCase().includes(s) ||
            l.tenantName?.toLowerCase().includes(s) ||
            l.city?.toLowerCase().includes(s)
        );
      }
      return paginate(items, params);
    }
    return this.get<PaginatedResponse<Location>>(
      `/locations${buildListQuery(params, { tenantId, q })}`
    );
  }

  async listPlans(): Promise<PaginatedResponse<Plan>> {
    if (useMockApi()) {
      await delay();
      return paginate(MOCK_PLANS);
    }
    return this.get<PaginatedResponse<Plan>>('/plans');
  }

  /** Real route + payload shape unconfirmed (other agent's plans CRUD not landed yet). */
  async createPlan(plan: Omit<Plan, 'id' | 'version' | 'createdAt' | 'updatedAt'>): Promise<Plan> {
    if (useMockApi()) {
      await delay();
      const now = new Date().toISOString();
      const created: Plan = {
        ...plan,
        id: `plan_${Date.now()}`,
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      MOCK_PLANS.push(created);
      return created;
    }
    return this.post<Plan>('/plans', plan);
  }

  async updatePlan(id: string, patch: Partial<Plan>): Promise<Plan> {
    if (useMockApi()) {
      await delay();
      const plan = MOCK_PLANS.find((p) => p.id === id);
      if (!plan) throw new Error(`Plan ${id} not found`);
      Object.assign(plan, patch, { updatedAt: new Date().toISOString() });
      return plan;
    }
    return this.patch<Plan>(`/plans/${id}`, patch);
  }

  async deletePlan(id: string): Promise<void> {
    if (useMockApi()) {
      await delay();
      const idx = MOCK_PLANS.findIndex((p) => p.id === id);
      if (idx >= 0) MOCK_PLANS.splice(idx, 1);
      return;
    }
    return this.delete<void>(`/plans/${id}`);
  }

  /** GET /central/subscriptions — CentralPaginationQueryDto: `page`, `pageSize`. */
  async listSubscriptions(params: PaginationParams = {}): Promise<PaginatedResponse<Subscription>> {
    if (useMockApi()) {
      await delay();
      return paginate(MOCK_SUBSCRIPTIONS, params);
    }
    return this.get<PaginatedResponse<Subscription>>(`/subscriptions${buildListQuery(params)}`);
  }

  /** Real route + payload shape unconfirmed. */
  async createSubscription(
    input: Pick<Subscription, 'tenantId' | 'planId' | 'billingMode'>
  ): Promise<Subscription> {
    if (useMockApi()) {
      await delay();
      const now = new Date().toISOString();
      const created: Subscription = {
        id: `sub_${Date.now()}`,
        tenantId: input.tenantId,
        planId: input.planId,
        status: 'TRIAL',
        currentPeriodStart: now,
        currentPeriodEnd: now,
        validUntil: now,
        cancelAtPeriodEnd: false,
        billingMode: input.billingMode,
        createdAt: now,
        updatedAt: now,
      };
      MOCK_SUBSCRIPTIONS.push(created);
      return created;
    }
    return this.post<Subscription>('/subscriptions', input);
  }

  async updateSubscriptionPlan(id: string, planId: string): Promise<Subscription> {
    if (useMockApi()) {
      await delay();
      const sub = MOCK_SUBSCRIPTIONS.find((s) => s.id === id);
      if (!sub) throw new Error(`Subscription ${id} not found`);
      sub.planId = planId;
      sub.updatedAt = new Date().toISOString();
      return sub;
    }
    return this.patch<Subscription>(`/subscriptions/${id}/plan`, { planId });
  }

  async cancelSubscription(id: string): Promise<Subscription> {
    if (useMockApi()) {
      await delay();
      const sub = MOCK_SUBSCRIPTIONS.find((s) => s.id === id);
      if (!sub) throw new Error(`Subscription ${id} not found`);
      sub.status = 'CANCELLED';
      sub.cancelAtPeriodEnd = true;
      sub.updatedAt = new Date().toISOString();
      return sub;
    }
    return this.post<Subscription>(`/subscriptions/${id}/cancel`, {});
  }

  async listModules(): Promise<PaginatedResponse<ModuleCatalogItem>> {
    if (useMockApi()) {
      await delay();
      return paginate(MOCK_MODULES);
    }
    return this.get<PaginatedResponse<ModuleCatalogItem>>('/modules');
  }

  async getTenantModules(tenantId: string): Promise<ModuleOverrideView[]> {
    if (useMockApi()) {
      await delay();
      return getModuleOverridesForTenant(tenantId);
    }
    return this.get<ModuleOverrideView[]>(`/tenants/${tenantId}/modules`);
  }

  /** GET /central/entitlements — CentralPaginationQueryDto: `page`, `pageSize`. */
  async listEntitlements(
    params: PaginationParams = {}
  ): Promise<PaginatedResponse<EntitlementRevisionSummary>> {
    if (useMockApi()) {
      await delay();
      return paginate(MOCK_ENTITLEMENTS, params);
    }
    return this.get<PaginatedResponse<EntitlementRevisionSummary>>(
      `/entitlements${buildListQuery(params)}`
    );
  }

  /** GET /central/devices — ListCentralDevicesDto: `page`, `pageSize`, `tenantId`. */
  async listDevices(
    tenantId?: string,
    params: PaginationParams = {}
  ): Promise<PaginatedResponse<Device>> {
    if (useMockApi()) {
      await delay();
      const items = tenantId ? MOCK_DEVICES.filter((d) => d.tenantId === tenantId) : MOCK_DEVICES;
      return paginate(items, params);
    }
    return this.get<PaginatedResponse<Device>>(`/devices${buildListQuery(params, { tenantId })}`);
  }

  /**
   * NOT BACKED BY AN API. There is no `GET /central/notifications` — no such controller
   * exists in apps/cloud-api, and this method used to request one anyway, which is how
   * the page ended up presenting invented rows as live platform data.
   *
   * The notification engine itself IS real (`notification_events` /
   * `notification_deliveries`), but it is tenant- AND employee-scoped: rows carry tenant
   * business content (alert titles/bodies/payloads such as stock levels and order
   * details) and name individual employee recipients. A cross-tenant operator feed over
   * it would be a new, broad exposure of tenant data to platform staff, so it is
   * deliberately not built here without an explicit product decision. See
   * `NOTIFICATIONS_BACKEND_AVAILABLE`.
   *
   * In mock mode this returns clearly-labelled demo fixtures; against a real API it
   * returns an empty envelope rather than calling a route that does not exist.
   */
  async listNotifications(): Promise<PaginatedResponse<NotificationItem>> {
    await delay();
    if (useMockApi()) {
      return paginate(MOCK_NOTIFICATIONS);
    }
    return { data: [], total: 0, page: 1, pageSize: 0, totalPages: 1 };
  }

  /**
   * NOT BACKED BY AN API. `apps/cloud-api/src/modules/central-admin/` declares exactly
   * ten controllers — `central/audit`, `central/devices`, `central/entitlement-keys`,
   * `central/entitlements`, `central/health`, `central/locations`, `central/modules`,
   * `central/plans`, `central/subscriptions`, `central/tenants` — plus `central/auth`
   * in `central-auth`. There is no `central/support` controller and no support ticket
   * or support note entity anywhere in cloud-api, so `GET /central/support/tickets`
   * would 404. It used to be requested anyway, and in mock mode the invented tickets
   * were rendered as if they were a live queue.
   *
   * Same treatment as notifications: demo fixtures in mock mode, an empty envelope
   * (never a call to a route that does not exist) against a real API, and a page-level
   * banner saying so. See `SUPPORT_BACKEND_AVAILABLE`.
   */
  async listSupportTickets(): Promise<PaginatedResponse<SupportTicket>> {
    await delay();
    if (useMockApi()) {
      return paginate(MOCK_SUPPORT_TICKETS);
    }
    return { data: [], total: 0, page: 1, pageSize: 0, totalPages: 1 };
  }

  /** NOT BACKED BY AN API — there is no `GET /central/support/notes`. See above. */
  async listSupportNotes(tenantId?: string): Promise<SupportNote[]> {
    await delay();
    if (useMockApi()) {
      return tenantId
        ? MOCK_SUPPORT_NOTES.filter((n) => n.tenantId === tenantId)
        : MOCK_SUPPORT_NOTES;
    }
    return [];
  }

  /**
   * GET /central/audit — ListCentralAuditDto: `page`, `pageSize`, `tenantId`, `q`.
   * Backed by the real `audit_logs` table (CentralAuditService), newest first.
   */
  async listAudit(
    tenantId?: string,
    q?: string,
    params: PaginationParams = {}
  ): Promise<PaginatedResponse<AuditEvent>> {
    if (useMockApi()) {
      await delay();
      let items = tenantId ? MOCK_AUDIT.filter((a) => a.tenantId === tenantId) : MOCK_AUDIT;
      if (q) {
        const s = q.toLowerCase();
        items = items.filter(
          (a) =>
            a.action.toLowerCase().includes(s) ||
            a.actorId?.toLowerCase().includes(s) ||
            a.tenantName?.toLowerCase().includes(s) ||
            a.entityType?.toLowerCase().includes(s)
        );
      }
      return paginate(items, params);
    }
    return this.get<PaginatedResponse<AuditEvent>>(
      `/audit${buildListQuery(params, { tenantId, q })}`
    );
  }

  // ── Demo tenants — real API only ────────────────────────────────────────
  // No mock-mode demo: a fake one would be exactly the invented rows this file warns against.

  /** GET /central/demo-tenants */
  listDemoTenants(): Promise<DemoTenant[]> {
    return this.get<DemoTenant[]>('/demo-tenants');
  }

  /** POST /central/demo-tenants — returns credentials shown once in the UI. */
  createDemoTenant(name?: string): Promise<DemoCredentials> {
    return this.post<DemoCredentials>('/demo-tenants', name ? { name } : {});
  }

  /** POST /central/demo-tenants/:id/reset — fresh credentials; 409 for a non-demo tenant. */
  resetDemoTenant(id: string): Promise<DemoCredentials> {
    return this.post<DemoCredentials>(`/demo-tenants/${encodeURIComponent(id)}/reset`, {});
  }

  /** DELETE /central/demo-tenants/:id — 409 for a non-demo tenant. */
  deleteDemoTenant(id: string): Promise<void> {
    return this.delete<void>(`/demo-tenants/${encodeURIComponent(id)}`);
  }

  /**
   * GET /central/crash-reports— keyset-paginated (`{ items, pagination }` from
   * `@pos/contracts`, NOT this file's offset `PaginatedResponse<T>`). `crash_reports`
   * is inserted into continuously by the anonymous ingest route, so offset paging
   * would skip/repeat rows — see `packages/contracts/src/crash-report.ts` and
   * `packages/contracts/src/pagination.ts`. Ordered `last_reported_at DESC, id DESC`
   * server-side; `cursor` is opaque and must be passed back verbatim from a previous
   * page's `pagination.next_cursor`.
   */
  async listCrashReports(
    params: {
      app?: CrashReportApp;
      from?: string;
      to?: string;
      cursor?: string;
      limit?: number;
    } = {}
  ): Promise<CrashReportListResponse> {
    if (useMockApi()) {
      await delay();
      return mockListCrashReports(params);
    }
    const search = new URLSearchParams();
    if (params.app) search.set('app', params.app);
    if (params.from) search.set('from', params.from);
    if (params.to) search.set('to', params.to);
    if (params.cursor) search.set('cursor', params.cursor);
    if (params.limit) search.set('limit', String(params.limit));
    const qs = search.toString();
    return this.get<CrashReportListResponse>(`/crash-reports${qs ? `?${qs}` : ''}`);
  }

  /** GET /central/crash-reports/:id — both samples in full. 404 for an unknown id. */
  async getCrashReport(id: string): Promise<CrashReportDetail> {
    if (useMockApi()) {
      await delay();
      return mockGetCrashReport(id);
    }
    return this.get<CrashReportDetail>(`/crash-reports/${id}`);
  }
}

/**
 * False until a real `GET /central/notifications` exists in apps/cloud-api. The
 * notifications screen reads this and refuses to present its rows as live platform
 * data — an operator must never mistake demo fixtures for the real thing.
 */
export const NOTIFICATIONS_BACKEND_AVAILABLE = false;

/**
 * False until a real `central/support` controller exists in apps/cloud-api. The support
 * screen reads this and refuses to present its tickets/notes as a live queue.
 */
export const SUPPORT_BACKEND_AVAILABLE = false;

export const centralApiClient = new CentralApiClient();
export default centralApiClient;
