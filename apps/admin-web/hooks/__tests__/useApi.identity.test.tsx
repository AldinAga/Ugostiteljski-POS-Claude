import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useEmployees, useLocations, useRoles, useLegalEntities } from '../useApi';
import { apiClient } from '@/api/client';

vi.mock('@/api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

const get = () => apiClient.get as ReturnType<typeof vi.fn>;

describe('useEmployees', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // EmployeeController.findAll takes the tenant from request.tenantId — there
  // is no tenantId query param on this route.
  it('calls GET /employees without a tenantId query param', async () => {
    get().mockResolvedValue([]);
    const { result } = renderHook(() => useEmployees(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiClient.get).toHaveBeenCalledWith('/employees');
  });

  it('passes activeOnly=true, which is the only value the controller narrows on', async () => {
    get().mockResolvedValue([]);
    const { result } = renderHook(() => useEmployees({ activeOnly: true }), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiClient.get).toHaveBeenCalledWith('/employees?activeOnly=true');
  });

  it('does not fetch when disabled (caller lacks tenancy.users.manage)', () => {
    renderHook(() => useEmployees(undefined, { enabled: false }), { wrapper });
    expect(apiClient.get).not.toHaveBeenCalled();
  });
});

describe('useRoles', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('calls GET /roles (tenant-scoped server-side)', async () => {
    get().mockResolvedValue([]);
    const { result } = renderHook(() => useRoles(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiClient.get).toHaveBeenCalledWith('/roles');
  });
});

describe('useLocations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // LocationController.findAll reads the tenant from the authenticated
  // request now, never the query string — sending tenantId there would just
  // get silently ignored (and TenancyGuard would 403 a mismatched value, but
  // that guard isn't exercised at this unit-test layer). `tenantId` is still
  // this hook's own cache-key/enabled-gate argument, so it still appears in
  // the query KEY, just not on the wire.
  it('does not send tenantId as a query param', async () => {
    get().mockResolvedValue([]);
    const { result } = renderHook(() => useLocations('tenant-1'), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiClient.get).toHaveBeenCalledWith('/locations');
  });

  it('appends activeOnly only when requested', async () => {
    get().mockResolvedValue([]);
    const { result } = renderHook(() => useLocations('tenant-1', { activeOnly: true }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiClient.get).toHaveBeenCalledWith('/locations?activeOnly=true');
  });

  it('does not fetch without a tenantId', () => {
    renderHook(() => useLocations(''), { wrapper });
    expect(apiClient.get).not.toHaveBeenCalled();
  });
});

describe('useLegalEntities', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not send tenantId as a query param — the server reads the authenticated tenant', async () => {
    get().mockResolvedValue([]);
    const { result } = renderHook(() => useLegalEntities('tenant-1'), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiClient.get).toHaveBeenCalledWith('/legal-entities');
  });
});
