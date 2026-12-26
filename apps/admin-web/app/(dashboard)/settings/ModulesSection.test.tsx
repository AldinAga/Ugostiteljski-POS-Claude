import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const mutateAsync = vi.fn();
const invalidate = vi.fn();
const modulesQuery = vi.fn();
const auditQuery = vi.fn();
vi.mock('@/hooks', () => ({ useSetTenantModuleEnabled: () => ({ mutateAsync }) }));
vi.mock('@/hooks/useModules', () => ({
  useModules: () => modulesQuery(),
  useModuleAudit: (...args: unknown[]) => auditQuery(...args),
  useInvalidateModules: () => invalidate,
}));

import { ModuleTogglesSection } from './ModulesSection';

const base = {
  description: null,
  category: null,
  surfaces: [],
  tenantToggleAllowed: true,
  effectiveState: true,
  effectiveReason: null,
  entitlement: { allowed: true, licenceState: 'active' },
  centralLock: { locked: false, reason: null, dependency: null },
  localEnabled: null,
  localReason: null,
  dependenciesSatisfied: true,
  activeLocationIds: ['l1', 'l2'],
  lastChangedAt: null,
  lastChangedSource: null,
};

const mods = [
  { ...base, key: 'inventory', name: 'Zalihe' },
  {
    ...base,
    key: 'delivery',
    name: 'Dostava (Wolt/Glovo)',
    effectiveState: false,
    effectiveReason: 'not_in_licence',
    entitlement: { allowed: false, licenceState: null },
    centralLock: { locked: true, reason: 'Nije u pretplati', dependency: null },
  },
  {
    ...base,
    key: 'procurement',
    name: 'Nabava',
    effectiveState: false,
    effectiveReason: 'dependency_disabled_by_tenant',
    dependenciesSatisfied: false,
    localEnabled: false,
    lastChangedAt: '2026-12-08T10:00:00Z',
    lastChangedSource: 'tenant_admin',
  },
];

const copy = { intro: 'x', errorFallback: 'y' };

beforeEach(() => {
  vi.clearAllMocks();
  modulesQuery.mockReturnValue({ data: { data: mods }, isLoading: false, isError: false });
  auditQuery.mockReturnValue({
    isLoading: false,
    isError: false,
    isSuccess: true,
    data: undefined,
  });
});

describe('ModuleTogglesSection', () => {
  it('shows a locked module with ZAKLJUCANO and the translated reason', () => {
    render(<ModuleTogglesSection copy={copy} />);
    const row = screen.getByTestId('module-delivery');
    const locked = row.querySelector('button[disabled]')!;
    expect(locked.textContent).toBe('ZAKLJUČANO');
    expect(row.textContent).toContain('ISKLJUČEN');
    expect(row.textContent).toContain('Razlog: Nije u licenci');
    expect(row.textContent).toContain('Nije u pretplati');
    expect(row.textContent).toContain('Poslednja promena: —, izvor: —');
    expect(screen.queryByLabelText('Uključi modul Dostava (Wolt/Glovo)')).toBeNull();
  });

  it('shows dependency status, locations, last change and source', () => {
    render(<ModuleTogglesSection copy={copy} />);
    expect(screen.getByTestId('module-inventory').textContent).toContain('Aktivan na lokacija: 2');
    const t = screen.getByTestId('module-procurement').textContent!;
    expect(t).toContain('Zavisni modul je isključen');
    expect(t).toContain('nisu ispunjene');
    expect(t).toContain('Vlasnik lokala');
  });

  it('toggles with the existing PATCH and invalidates the query', async () => {
    mutateAsync.mockResolvedValue({});
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<ModuleTogglesSection copy={copy} />);
    fireEvent.click(screen.getByLabelText('Isključi modul Zalihe'));
    await waitFor(() => expect(invalidate).toHaveBeenCalled());
    expect(mutateAsync).toHaveBeenCalledWith({
      moduleKey: 'inventory',
      data: { enabled: false, reason: 'admin-web' },
    });
  });

  it('loading state is announced as status', () => {
    modulesQuery.mockReturnValue({ data: undefined, isLoading: true, isError: false });
    render(<ModuleTogglesSection copy={copy} />);
    expect(screen.getByRole('status').textContent).toContain('Učitavanje modula');
  });

  it('opens history with entries', () => {
    auditQuery.mockReturnValue({
      isLoading: false,
      isError: false,
      isSuccess: true,
      data: {
        total: 1,
        limit: 50,
        offset: 0,
        data: [
          {
            id: 'a1',
            actorType: 'tenant_admin',
            actorId: null,
            action: 'modules.local_toggle',
            before: null,
            after: { moduleKey: 'inventory', enabled: false, reason: 'admin-web' },
            createdAt: '2026-12-08T10:00:00Z',
          },
        ],
      },
    });
    render(<ModuleTogglesSection copy={copy} />);
    fireEvent.click(screen.getByLabelText('Istorija promena modula Zalihe'));
    const region = screen.getByRole('region', { name: /Istorija promena: Zalihe/ });
    expect(region.textContent).toContain('isključen');
    expect(region.textContent).toContain('Vlasnik lokala');
  });

  it('shows empty and error states of history', () => {
    render(<ModuleTogglesSection copy={copy} />);
    fireEvent.click(screen.getByLabelText('Istorija promena modula Zalihe'));
    expect(screen.getByText('Nema zabeleženih promena.')).toBeTruthy();
    auditQuery.mockReturnValue({
      isLoading: false,
      isError: true,
      isSuccess: false,
      refetch: vi.fn(),
    });
    fireEvent.click(screen.getByLabelText('Istorija promena modula Zalihe'));
    fireEvent.click(screen.getByLabelText('Istorija promena modula Zalihe'));
    expect(screen.getByRole('alert').textContent).toContain('Istorija nije učitana');
  });
});
