/** @author Ald1n <https://ald1n.com> */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const modulesQuery = vi.fn();
const auditQuery = vi.fn();
vi.mock('@/hooks/useModules', () => ({
  useModules: () => modulesQuery(),
  useModuleAudit: (...args: unknown[]) => auditQuery(...args),
  useInvalidateModules: () => vi.fn(),
}));

const ENDPOINT = {
  id: 'e1',
  url: 'https://erp.example.rs/hook',
  description: null,
  enabled: true,
};
const idle = { mutateAsync: vi.fn(), isPending: false };
vi.mock('@/hooks', () => ({
  useSetTenantModuleEnabled: () => idle,
  useTenant: () => ({
    data: { id: 't', name: 'Lokal', slug: 'lokal', branding: {} },
    isLoading: false,
    isError: false,
  }),
  useUpdateTenant: () => idle,
  useLocations: () => ({ data: [] }),
  useDeliverySettings: () => ({ data: undefined, isLoading: false }),
  useUpsertDeliverySettings: () => idle,
  useUploadTenantLogo: () => idle,
  useUploadTenantBackground: () => idle,
  useWebhookEndpoints: () => ({ data: [ENDPOINT], isLoading: false }),
  useCreateWebhookEndpoint: () => idle,
  useUpdateWebhookEndpoint: () => idle,
  useDeleteWebhookEndpoint: () => idle,
}));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (select: (s: unknown) => unknown) =>
    select({ user: { tenantId: 't' }, permissionsLoaded: true }),
}));
vi.mock('@/components/PermissionGate', () => ({
  usePermission: () => true,
  useAnyPermission: () => true,
}));
vi.mock('@/components/PageHeader', () => ({ PageHeader: () => null }));
// The real StornoThresholdSection renders; only its data hook is replaced (it needs a QueryClient).
vi.mock('@/hooks/useStornoThreshold', () => ({
  useStornoThreshold: () => ({ data: undefined, isLoading: false, isError: false }),
  useSaveStornoThreshold: () => idle,
}));

import { ModuleTogglesSection } from './ModulesSection';
import SettingsPage from './page';

const base = {
  description: null,
  category: null,
  surfaces: [],
  tenantToggleAllowed: false,
  effectiveState: true,
  effectiveReason: null,
  entitlement: { allowed: true, licenceState: 'active' },
  centralLock: { locked: false, reason: null, dependency: null },
  localEnabled: null,
  localReason: null,
  dependenciesSatisfied: true,
  activeLocationIds: [],
  lastChangedAt: null,
  lastChangedSource: null,
  key: 'inventory',
  name: 'Zalihe',
};

describe('Podešavanja: pristupačnost', () => {
  it('module note text is not dimmed with opacity and history paging has 40px targets', () => {
    modulesQuery.mockReturnValue({ data: { data: [base] }, isLoading: false, isError: false });
    auditQuery.mockReturnValue({
      isLoading: false,
      isError: false,
      isSuccess: true,
      data: { data: [], total: 99 },
    });
    const { container } = render(
      <ModuleTogglesSection copy={{ intro: 'x', errorFallback: 'y' }} />
    );
    expect(container.querySelector('[class*="opacity-70"]')).toBeNull();
    fireEvent.click(screen.getByLabelText('Istorija promena modula Zalihe'));
    expect(screen.getByRole('button', { name: 'Sledeća' }).className).toContain('min-h-10');
    expect(screen.getByRole('button', { name: 'Prethodna' }).className).toContain('min-h-10');
  });

  it('webhook actions have 40px touch targets', () => {
    render(<SettingsPage />);
    for (const name of [/^Regeneriši secret/, /^Ukloni/, /uključen$/]) {
      expect(screen.getByRole('button', { name }).className).toContain('min-h-10');
    }
  });

  it('placeholder hints use a readable gray, not gray-400 without a dark variant', () => {
    render(<SettingsPage />);
    const hint = screen.getByText('Nema loga');
    expect(hint.classList.contains('text-gray-400')).toBe(false);
    expect(hint.className).toContain('text-gray-500');
  });

  it('webhook action buttons say which endpoint they act on', () => {
    render(<SettingsPage />);
    expect(
      screen.getByRole('button', { name: 'Regeneriši secret za https://erp.example.rs/hook' })
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Ukloni endpoint https://erp.example.rs/hook' })
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Endpoint https://erp.example.rs/hook: uključen' })
    ).toBeTruthy();
  });

  it('webhook table headers are column headers', () => {
    render(<SettingsPage />);
    for (const th of screen.getAllByRole('columnheader')) {
      expect(th.getAttribute('scope')).toBe('col');
    }
  });

  it('logo and cover uploads are reachable by keyboard (not display:none)', () => {
    render(<SettingsPage />);
    for (const name of ['Otpremi logo restorana', 'Otpremi naslovnu fotografiju']) {
      const input = screen.getByLabelText(name);
      expect(input.classList.contains('hidden')).toBe(false);
      expect(input.classList.contains('sr-only')).toBe(true);
    }
  });

  it('no gray-500 text is left without a dark variant', () => {
    const { container } = render(<SettingsPage />);
    const bare = Array.from(container.querySelectorAll('[class*="text-gray-500"]')).filter(
      (el) => !el.className.includes('dark:text-gray-400')
    );
    expect(bare.map((el) => el.outerHTML.slice(0, 80))).toEqual([]);
  });

  it('an empty organization name is announced and tied to the field', async () => {
    render(<SettingsPage />);
    const name = screen.getByLabelText('Naziv');
    expect(name.className).toContain('min-h-10');
    fireEvent.change(name, { target: { value: '   ' } });
    fireEvent.submit(name.closest('form')!);
    const alert = await waitFor(() => screen.getByText('Naziv je obavezan.'));
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.className).toContain('dark:text-red-400');
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(name.getAttribute('aria-describedby')).toBe(alert.id);
  });
});
