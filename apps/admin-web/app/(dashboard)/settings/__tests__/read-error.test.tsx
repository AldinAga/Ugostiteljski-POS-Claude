import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { http } from '@/lib/__tests__/httpError';

type Q = { data?: unknown; isLoading: boolean; isError: boolean; error?: unknown };
const ok: Q = { data: [], isLoading: false, isError: false };
let locations: Q;
let endpoints: Q;

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (select: (state: unknown) => unknown) =>
    select({ user: { tenantId: 'tenant' }, permissionsLoaded: true }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('../ModulesSection', () => ({ ModuleTogglesSection: () => null }));
vi.mock('@/components/settings/StornoThresholdSection', () => ({
  StornoThresholdSection: () => null,
}));
vi.mock('@/hooks', () => {
  const mut = () => ({ mutateAsync: vi.fn(), isPending: false });
  return {
    useTenant: () => ({ data: undefined, isLoading: false, isError: false }),
    useUpdateTenant: mut,
    useLocations: () => locations,
    useDeliverySettings: () => ({ data: [], isLoading: false, isError: false }),
    useUpsertDeliverySettings: mut,
    useUploadTenantLogo: mut,
    useUploadTenantBackground: mut,
    useWebhookEndpoints: () => endpoints,
    useCreateWebhookEndpoint: mut,
    useUpdateWebhookEndpoint: mut,
    useDeleteWebhookEndpoint: mut,
  };
});

import SettingsPage from '../page';

const fail = (error: unknown): Q => ({ data: undefined, isLoading: false, isError: true, error });
const LOC_OWN = 'Nije moguće učitati lokacije.';
const EP_OWN = 'Nije moguće učitati endpoint-e.';
const alerts = () => screen.queryAllByRole('alert').map((a) => a.textContent ?? '');

describe('settings: locations (delivery) on a failed read', () => {
  beforeEach(() => {
    locations = ok;
    endpoints = ok;
  });

  it('402 subscription_expired shows the licence text, not "Nema lokacija."', () => {
    locations = fail(http(402, 'subscription_expired'));
    render(<SettingsPage />);
    expect(alerts().some((t) => /Licenca je istekla/.test(t))).toBe(true);
    expect(screen.getByRole('link', { name: 'Licenca' }).getAttribute('href')).toBe('/pretplata');
    expect(screen.queryByText('Nema lokacija.')).toBeNull();
    expect(screen.queryByText(LOC_OWN)).toBeNull();
  });

  it('402 licence_blocked shows the block text', () => {
    locations = fail(http(402, 'licence_blocked'));
    render(<SettingsPage />);
    expect(alerts().some((t) => /Licenca je blokirana/.test(t))).toBe(true);
    expect(alerts().some((t) => /istekla/.test(t))).toBe(false);
    expect(screen.queryByText('Nema lokacija.')).toBeNull();
  });

  it.each([
    ['500', http(500)],
    ['an error with no status', new Error('boom')],
  ])('%s keeps its own text, never the empty state', (_n, err) => {
    locations = fail(err);
    render(<SettingsPage />);
    expect(alerts()).toContain(LOC_OWN);
    expect(screen.queryByRole('link', { name: 'Licenca' })).toBeNull();
    expect(screen.queryByText('Nema lokacija.')).toBeNull();
  });
});

describe('settings: webhook endpoints on a failed read', () => {
  beforeEach(() => {
    locations = ok;
    endpoints = ok;
  });

  it('402 subscription_expired shows the licence text, not "Nema podešenih endpoint-a."', () => {
    endpoints = fail(http(402, 'subscription_expired'));
    render(<SettingsPage />);
    expect(alerts().some((t) => /Licenca je istekla/.test(t))).toBe(true);
    expect(screen.getByRole('link', { name: 'Licenca' }).getAttribute('href')).toBe('/pretplata');
    expect(screen.queryByText(/Nema podešenih endpoint-a/)).toBeNull();
    expect(screen.queryByText(EP_OWN)).toBeNull();
  });

  it('402 licence_blocked shows the block text', () => {
    endpoints = fail(http(402, 'licence_blocked'));
    render(<SettingsPage />);
    expect(alerts().some((t) => /Licenca je blokirana/.test(t))).toBe(true);
    expect(alerts().some((t) => /istekla/.test(t))).toBe(false);
    expect(screen.queryByText(/Nema podešenih endpoint-a/)).toBeNull();
  });

  it.each([
    ['500', http(500)],
    ['an error with no status', new Error('boom')],
  ])('%s keeps its own text, never the empty state', (_n, err) => {
    endpoints = fail(err);
    render(<SettingsPage />);
    expect(alerts()).toContain(EP_OWN);
    expect(screen.queryByRole('link', { name: 'Licenca' })).toBeNull();
    expect(screen.queryByText(/Nema podešenih endpoint-a/)).toBeNull();
  });
});
