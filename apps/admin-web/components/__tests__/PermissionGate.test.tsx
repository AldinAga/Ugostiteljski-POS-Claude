import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@/api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), setToken: vi.fn() },
}));
vi.mock('@/lib/env', () => ({ getDefaultTenantId: () => 'tenant-1' }));

const { useAuthStore } = await import('@/stores/auth-store');
const { default: PermissionGate, PermissionRequired } = await import('../PermissionGate');
const { visibleNavigation, navigation } = await import('../DashboardSidebar');
const { PERMISSIONS } = await import('@/lib/permissions');

function signInWith(permissions: string[]) {
  useAuthStore.setState({
    user: {
      id: 'emp-1',
      email: 'ana@pos.local',
      name: 'Ana',
      role: '',
      tenantId: 'tenant-1',
      permissions,
    },
    isAuthenticated: true,
    permissionsLoaded: true,
    permissionsError: null,
  });
}

describe('PermissionGate', () => {
  beforeEach(() => {
    useAuthStore.setState({
      user: null,
      isAuthenticated: false,
      permissionsLoaded: false,
      permissionsError: null,
    });
  });

  it('renders children when the caller holds the permission', () => {
    signInWith([PERMISSIONS.TENANCY_USERS_MANAGE]);
    render(
      <PermissionGate permission={PERMISSIONS.TENANCY_USERS_MANAGE}>
        <button type="button">Novi zaposlenik</button>
      </PermissionGate>
    );
    expect(screen.getByRole('button', { name: 'Novi zaposlenik' })).toBeTruthy();
  });

  it('renders nothing when the caller lacks the permission', () => {
    signInWith([PERMISSIONS.ANALYTICS_REPORTS_VIEW]);
    render(
      <PermissionGate permission={PERMISSIONS.TENANCY_USERS_MANAGE}>
        <button type="button">Novi zaposlenik</button>
      </PermissionGate>
    );
    expect(screen.queryByRole('button', { name: 'Novi zaposlenik' })).toBeNull();
  });

  it('renders nothing when no session exists at all', () => {
    render(
      <PermissionGate permission={PERMISSIONS.TENANCY_USERS_MANAGE}>
        <button type="button">Novi zaposlenik</button>
      </PermissionGate>
    );
    expect(screen.queryByRole('button', { name: 'Novi zaposlenik' })).toBeNull();
  });

  it('supports anyOf semantics', () => {
    signInWith([PERMISSIONS.TENANCY_MODULES_MANAGE]);
    render(
      <PermissionGate anyOf={[PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.TENANCY_MODULES_MANAGE]}>
        <span>postavke</span>
      </PermissionGate>
    );
    expect(screen.getByText('postavke')).toBeTruthy();
  });

  it('renders the fallback instead of the children when denied', () => {
    signInWith([]);
    render(
      <PermissionGate
        permission={PERMISSIONS.SETTINGS_MANAGE}
        fallback={<span>nema pristupa</span>}
      >
        <span>uredi</span>
      </PermissionGate>
    );
    expect(screen.getByText('nema pristupa')).toBeTruthy();
    expect(screen.queryByText('uredi')).toBeNull();
  });
});

describe('PermissionRequired', () => {
  it('renders the page when allowed', () => {
    signInWith([PERMISSIONS.TENANCY_USERS_MANAGE]);
    render(
      <PermissionRequired permission={PERMISSIONS.TENANCY_USERS_MANAGE}>
        <p>tablica zaposlenika</p>
      </PermissionRequired>
    );
    expect(screen.getByText('tablica zaposlenika')).toBeTruthy();
  });

  it('explains the missing permission instead of rendering the page', () => {
    signInWith([]);
    render(
      <PermissionRequired permission={PERMISSIONS.TENANCY_USERS_MANAGE}>
        <p>tablica zaposlenika</p>
      </PermissionRequired>
    );
    expect(screen.queryByText('tablica zaposlenika')).toBeNull();
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('tenancy.users.manage');
  });

  it('shows a loading state, not a denial, before permissions have loaded', () => {
    useAuthStore.setState({
      user: { id: 'e', email: '', name: '', role: '', tenantId: 't', permissions: [] },
      isAuthenticated: true,
      permissionsLoaded: false,
      permissionsError: null,
    });
    render(
      <PermissionRequired permission={PERMISSIONS.TENANCY_USERS_MANAGE}>
        <p>tablica zaposlenika</p>
      </PermissionRequired>
    );
    expect(screen.queryByText('tablica zaposlenika')).toBeNull();
    expect(screen.getByRole('status')).toBeTruthy();
  });
});

describe('visibleNavigation', () => {
  it('hides Zaposlenici without tenancy.users.manage', () => {
    const names = visibleNavigation([]).map((item) => item.name);
    expect(names).not.toContain('Zaposlenici');
    expect(names).not.toContain('Izvještaji');
    expect(names).not.toContain('Postavke');
  });

  it('shows Zaposlenici with tenancy.users.manage', () => {
    const names = visibleNavigation([PERMISSIONS.TENANCY_USERS_MANAGE]).map((item) => item.name);
    expect(names).toContain('Zaposlenici');
    expect(names).not.toContain('Izvještaji');
  });

  it('shows Postavke when the caller holds either of its keys', () => {
    expect(visibleNavigation([PERMISSIONS.SETTINGS_MANAGE]).map((i) => i.name)).toContain(
      'Postavke'
    );
    expect(visibleNavigation([PERMISSIONS.TENANCY_MODULES_MANAGE]).map((i) => i.name)).toContain(
      'Postavke'
    );
  });

  it('always shows routes whose cloud-api GET carries no @RequirePermission', () => {
    const names = visibleNavigation([]).map((item) => item.name);
    expect(names).toEqual([
      'Nadzorna ploča',
      'Lokacije',
      'Katalog',
      'Artikli',
      'Jedinice mjere',
      'Lager',
      'Magacin',
      'Raspored stolova',
      'Nabava',
    ]);
  });

  it('shows everything for a full permission set', () => {
    const all = navigation.flatMap((item) => item.anyOf ?? []);
    expect(visibleNavigation(all)).toHaveLength(navigation.length);
  });

  it('points at real App Router paths (the (dashboard) group adds no URL segment)', () => {
    for (const item of navigation) {
      expect(item.href.startsWith('/dashboard')).toBe(false);
    }
  });
});
