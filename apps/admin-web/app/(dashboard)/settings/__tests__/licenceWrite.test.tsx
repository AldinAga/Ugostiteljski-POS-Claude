import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  WRITE_STATES,
  applyLicenceState,
  isOff,
  resetLicenceState,
} from '@/lib/__tests__/licenceStates';

const MODULE = {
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
  activeLocationIds: [],
  lastChangedAt: null,
  lastChangedSource: null,
  key: 'inventory',
  name: 'Zalihe',
};
vi.mock('@/hooks/useModules', () => ({
  useModules: () => ({ data: { data: [MODULE] }, isLoading: false, isError: false }),
  useModuleAudit: () => ({ isLoading: false, isError: false, isSuccess: true, data: { data: [] } }),
  useInvalidateModules: () => vi.fn(),
}));
const idle = { mutateAsync: vi.fn(), isPending: false };
const updateEndpoint = vi.fn();
vi.mock('@/hooks', () => ({
  useSetTenantModuleEnabled: () => idle,
  useTenant: () => ({
    data: { id: 't', name: 'Lokal', slug: 'lokal', branding: {} },
    isLoading: false,
    isError: false,
  }),
  useUpdateTenant: () => idle,
  useLocations: () => ({ data: [{ id: 'l1', name: 'Centar' }] }),
  useDeliverySettings: () => ({ data: [], isLoading: false }),
  useUpsertDeliverySettings: () => idle,
  useUploadTenantLogo: () => idle,
  useUploadTenantBackground: () => idle,
  useWebhookEndpoints: () => ({
    data: [{ id: 'e1', url: 'https://erp.example.rs/hook', description: null, enabled: true }],
    isLoading: false,
  }),
  useCreateWebhookEndpoint: () => idle,
  useUpdateWebhookEndpoint: () => ({ mutateAsync: updateEndpoint, isPending: false }),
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
vi.mock('@/hooks/useStornoThreshold', () => ({
  useStornoThreshold: () => ({
    data: {
      locationId: 'l1',
      thresholdMinor: 150000,
      version: 2,
      appliedVersion: null,
      appliedThresholdMinor: null,
      appliedAt: null,
      updatedAt: null,
      updatedBy: null,
    },
    isLoading: false,
    isError: false,
  }),
  useSaveStornoThreshold: () => idle,
}));

import SettingsPage from '../page';

afterEach(resetLicenceState);

describe('settings: every changing control per licence state', () => {
  it.each(WRITE_STATES)('$name', ({ status, text }) => {
    applyLicenceState(status);
    render(<SettingsPage />);
    const writes = [
      screen.getByLabelText('Naziv'),
      screen.getByRole('button', { name: 'Isključi modul Zalihe' }),
      screen.getByRole('button', { name: /^Ukloni endpoint/ }),
      screen.getByRole('button', { name: 'Sačuvaj prag' }),
    ];
    // Reading is never part of the lock: the module history stays reachable.
    const history = screen.getByRole('button', { name: 'Istorija promena modula Zalihe' });
    if (text) {
      writes.forEach((el) => expect(isOff(el)).toBe(true));
      expect(screen.getByTestId('write-lock-notice').textContent).toMatch(text);
    } else {
      writes.forEach((el) => expect(isOff(el)).toBe(false));
      expect(screen.queryByTestId('write-lock-notice')).toBeNull();
    }
    expect(isOff(history)).toBe(false);
  });

  it('a revealed webhook secret can still be hidden after the licence lapses', async () => {
    updateEndpoint.mockResolvedValue({ id: 'e1', secret: 'tajna-vrednost' });
    render(<SettingsPage />);
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'Regeneriši secret za https://erp.example.rs/hook' })
      );
    });
    expect(screen.getByText('tajna-vrednost')).toBeTruthy();
    act(() => applyLicenceState({ state: 'EXPIRED', reason: 'expired' }));
    expect(
      isOff(screen.getByRole('button', { name: 'Ukloni endpoint https://erp.example.rs/hook' }))
    ).toBe(true);
    const hide = screen.getByRole('button', { name: 'Sakrij' });
    expect(isOff(hide)).toBe(false);
    fireEvent.click(hide);
    expect(screen.queryByText('tajna-vrednost')).toBeNull();
  });
});
