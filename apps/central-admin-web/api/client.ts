import { getApiUrl, useMockApi } from '@/lib/env';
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

function delay(ms = 200): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function paginate<T>(items: T[], page = 1, pageSize = 50): PaginatedResponse<T> {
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
  private token: string | null = null;

  constructor(baseUrl?: string) {
    this.baseUrl = baseUrl || getApiUrl();
  }

  setToken(token: string | null) {
    this.token = token;
  }

  private async request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    const headers: HeadersInit = {
      'Content-Type': 'application/json',
      ...options.headers,
    };

    if (this.token) {
      (headers as Record<string, string>)['Authorization'] = `Bearer ${this.token}`;
    }

    const response = await fetch(`${this.baseUrl}${endpoint}`, {
      ...options,
      headers,
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: 'API Error' }));
      throw new Error(error.message || `HTTP ${response.status}`);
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

  // ── Domain helpers (mock-aware) ──────────────────────────────────────────

  async getHealthSummary(): Promise<HealthSummary> {
    if (useMockApi()) {
      await delay();
      return MOCK_HEALTH;
    }
    return this.get<HealthSummary>('/v1/health/summary');
  }

  async listTenants(q?: string): Promise<PaginatedResponse<Tenant>> {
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
      return paginate(items);
    }
    const qs = q ? `?q=${encodeURIComponent(q)}` : '';
    return this.get<PaginatedResponse<Tenant>>(`/v1/tenants${qs}`);
  }

  async getTenant(id: string): Promise<Tenant | undefined> {
    if (useMockApi()) {
      await delay();
      return MOCK_TENANTS.find((t) => t.id === id);
    }
    return this.get<Tenant>(`/v1/tenants/${id}`);
  }

  async listLocations(tenantId?: string): Promise<PaginatedResponse<Location>> {
    if (useMockApi()) {
      await delay();
      const items = tenantId
        ? MOCK_LOCATIONS.filter((l) => l.tenantId === tenantId)
        : MOCK_LOCATIONS;
      return paginate(items);
    }
    const qs = tenantId ? `?tenantId=${encodeURIComponent(tenantId)}` : '';
    return this.get<PaginatedResponse<Location>>(`/v1/locations${qs}`);
  }

  async listPlans(): Promise<PaginatedResponse<Plan>> {
    if (useMockApi()) {
      await delay();
      return paginate(MOCK_PLANS);
    }
    return this.get<PaginatedResponse<Plan>>('/v1/plans');
  }

  async listSubscriptions(): Promise<PaginatedResponse<Subscription>> {
    if (useMockApi()) {
      await delay();
      return paginate(MOCK_SUBSCRIPTIONS);
    }
    return this.get<PaginatedResponse<Subscription>>('/v1/subscriptions');
  }

  async listModules(): Promise<PaginatedResponse<ModuleCatalogItem>> {
    if (useMockApi()) {
      await delay();
      return paginate(MOCK_MODULES);
    }
    return this.get<PaginatedResponse<ModuleCatalogItem>>('/v1/modules');
  }

  async getTenantModules(tenantId: string): Promise<ModuleOverrideView[]> {
    if (useMockApi()) {
      await delay();
      return getModuleOverridesForTenant(tenantId);
    }
    return this.get<ModuleOverrideView[]>(`/v1/tenants/${tenantId}/modules`);
  }

  async listEntitlements(): Promise<PaginatedResponse<EntitlementRevisionSummary>> {
    if (useMockApi()) {
      await delay();
      return paginate(MOCK_ENTITLEMENTS);
    }
    return this.get<PaginatedResponse<EntitlementRevisionSummary>>('/v1/entitlements');
  }

  async listDevices(tenantId?: string): Promise<PaginatedResponse<Device>> {
    if (useMockApi()) {
      await delay();
      const items = tenantId
        ? MOCK_DEVICES.filter((d) => d.tenantId === tenantId)
        : MOCK_DEVICES;
      return paginate(items);
    }
    const qs = tenantId ? `?tenantId=${encodeURIComponent(tenantId)}` : '';
    return this.get<PaginatedResponse<Device>>(`/v1/devices${qs}`);
  }

  async listNotifications(): Promise<PaginatedResponse<NotificationItem>> {
    if (useMockApi()) {
      await delay();
      return paginate(MOCK_NOTIFICATIONS);
    }
    return this.get<PaginatedResponse<NotificationItem>>('/v1/notifications');
  }

  async listSupportTickets(): Promise<PaginatedResponse<SupportTicket>> {
    if (useMockApi()) {
      await delay();
      return paginate(MOCK_SUPPORT_TICKETS);
    }
    return this.get<PaginatedResponse<SupportTicket>>('/v1/support/tickets');
  }

  async listSupportNotes(tenantId?: string): Promise<SupportNote[]> {
    if (useMockApi()) {
      await delay();
      return tenantId
        ? MOCK_SUPPORT_NOTES.filter((n) => n.tenantId === tenantId)
        : MOCK_SUPPORT_NOTES;
    }
    const qs = tenantId ? `?tenantId=${encodeURIComponent(tenantId)}` : '';
    return this.get<SupportNote[]>(`/v1/support/notes${qs}`);
  }

  async listAudit(tenantId?: string): Promise<PaginatedResponse<AuditEvent>> {
    if (useMockApi()) {
      await delay();
      const items = tenantId
        ? MOCK_AUDIT.filter((a) => a.tenantId === tenantId)
        : MOCK_AUDIT;
      return paginate(items);
    }
    const qs = tenantId ? `?tenantId=${encodeURIComponent(tenantId)}` : '';
    return this.get<PaginatedResponse<AuditEvent>>(`/v1/audit${qs}`);
  }
}

export const centralApiClient = new CentralApiClient();
export default centralApiClient;
