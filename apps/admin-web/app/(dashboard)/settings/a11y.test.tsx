/** @author Ald1n <https://ald1n.com> */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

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
    for (const name of ['Regeneriši secret', 'Ukloni', 'Uključen']) {
      expect(screen.getByRole('button', { name }).className).toContain('min-h-10');
    }
  });

  it('placeholder hints use a readable gray, not gray-400 without a dark variant', () => {
    render(<SettingsPage />);
    const hint = screen.getByText('Nema loga');
    expect(hint.classList.contains('text-gray-400')).toBe(false);
    expect(hint.className).toContain('text-gray-500');
  });
});
