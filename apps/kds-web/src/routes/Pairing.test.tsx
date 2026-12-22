import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const gateway = vi.hoisted(() => ({ post: vi.fn() }));
const startPage = vi.hoisted(() => ({
  goToStartPage: vi.fn(),
  buildHandbackUrl: vi.fn(() => null as string | null),
}));

vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));
vi.mock('@/utils/startPage', () => startPage);

import { Login } from './Login';
import { App } from '@/App';
import { AuthProvider } from '@/components/AuthProvider';
import { hasUsablePairing, usePairingStore } from '@/stores/pairingStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useAuthStore } from '@/stores/authStore';
import { readDeviceCredential, saveDeviceCredential } from '@/utils/deviceCredential';

/** What the gateway hands an approved kitchen screen once. */
function approvedBody(over: Record<string, unknown> = {}) {
  return {
    device: {
      id: 'dev-1',
      siteId: 's',
      name: 'Kuhinja',
      tenantId: 'tenant-1',
      locationId: 'loc-1',
      status: 'active',
      createdAt: '',
      updatedAt: '',
    },
    credential: 'a'.repeat(64),
    locatorToken: 'loc-token',
    deviceType: 'kds',
    kitchenStationId: null,
    ...over,
  };
}

function renderLogin(initial = '/login') {
  return render(
    <MemoryRouter initialEntries={[initial]}>
      <AuthProvider>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/dashboard" element={<div>DASHBOARD</div>} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>
  );
}

/** The gateway's approval routes: a created request that stays pending. */
function stubApprovalRoutes() {
  const fetchMock = vi.fn(async (_url: string, init: RequestInit = {}) =>
    init.method === 'POST'
      ? ({
          status: 201,
          ok: true,
          json: async () => ({
            requestId: 'req-1',
            secret: 's'.repeat(64),
            verificationCode: '482173',
            suggestedName: 'Kuhinja 2',
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
          }),
        } as Response)
      : ({
          status: 200,
          ok: true,
          json: async () => ({ status: 'pending', verificationCode: '482173' }),
        } as Response)
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

let fetchMock: ReturnType<typeof stubApprovalRoutes>;

beforeEach(() => {
  vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
  fetchMock = stubApprovalRoutes();
  localStorage.clear();
  sessionStorage.clear();
  gateway.post.mockReset();
  startPage.goToStartPage.mockReset();
  startPage.buildHandbackUrl.mockReset().mockReturnValue(null);
  usePairingStore.getState().unpair();
  useSettingsStore.setState({ kitchenStationId: null, locationId: '' });
  useAuthStore.setState({ isAuthenticated: false, isLoading: false });
});

it('unpair drops the saved boards, and only those', () => {
  localStorage.setItem('kds_board_cache:t-1:l1:s1', '{}');
  localStorage.setItem('till_other', 'keep');
  usePairingStore.getState().unpair();
  expect(localStorage.getItem('kds_board_cache:t-1:l1:s1')).toBeNull();
  expect(localStorage.getItem('till_other')).toBe('keep');
});

it('a half-written pairing (no tenant) is dropped together with the saved boards', () => {
  saveDeviceCredential({ deviceId: 'dev-1', credential: 'a'.repeat(64) });
  localStorage.setItem('kds_board_cache:t-1:l1:s1', '{}');
  localStorage.setItem('till_other', 'keep');
  expect(hasUsablePairing()).toBe(false);
  expect(readDeviceCredential()).toBeNull();
  expect(localStorage.getItem('kds_board_cache:t-1:l1:s1')).toBeNull();
  expect(localStorage.getItem('till_other')).toBe('keep');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});

describe('kitchen screen pairing (gateway mode)', () => {
  it('gateway mode asks to be approved and shows the number, not email', async () => {
    renderLogin();
    expect(await screen.findByRole('heading', { name: 'Čeka odobrenje' })).toBeInTheDocument();
    expect(await screen.findByText('48 21 73')).toBeInTheDocument();
    expect(screen.getByText('Broj za proveru')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Vlasnik ili menadžer treba da odobri ovaj uređaj u Upravljanju lokalom → Povezivanje restorana.'
      )
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/pairing/requests',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ deviceType: 'kds' }) })
    );
    expect(screen.queryByLabelText('Kod')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Email')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Lozinka')).not.toBeInTheDocument();
  });

  it('offers no way to a typed code', async () => {
    renderLogin();
    expect(await screen.findByText('48 21 73')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Imam kod' })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('the public /pairing route is the same screen (the start page links to it)', async () => {
    render(
      <MemoryRouter initialEntries={['/pairing']}>
        <App />
      </MemoryRouter>
    );
    expect(await screen.findByRole('heading', { name: 'Čeka odobrenje' })).toBeInTheDocument();
  });

  it('a #kod= address is not redeemed: the screen asks to be approved like any other visit', async () => {
    window.history.replaceState(null, '', '/login#kod=ABCD2345');
    renderLogin();

    expect(await screen.findByText('48 21 73')).toBeInTheDocument();
    expect(gateway.post).not.toHaveBeenCalled();
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('ABCD2345');
  });
});

describe('kitchen screen pairing store: storing an approval', () => {
  it('stores the credential, the location and the station the approval named', () => {
    const ok = usePairingStore
      .getState()
      .acceptPairing(approvedBody({ kitchenStationId: 'st-9' }) as never);

    expect(ok).toBe(true);
    expect(readDeviceCredential()).toMatchObject({
      deviceId: 'dev-1',
      credential: 'a'.repeat(64),
      tenantId: 'tenant-1',
      locatorToken: 'loc-token',
    });
    expect(useSettingsStore.getState()).toMatchObject({
      locationId: 'loc-1',
      kitchenStationId: 'st-9',
    });
  });

  it('refuses a till, and an answer that names no type, and stores nothing', () => {
    for (const deviceType of ['pos', undefined]) {
      const ok = usePairingStore.getState().acceptPairing(approvedBody({ deviceType }) as never);
      expect(ok).toBe(false);
      expect(usePairingStore.getState().errorKind).toBe('till-device');
      expect(readDeviceCredential()).toBeNull();
    }
  });

  it('refuses a device with no tenant and stores nothing', () => {
    const body = approvedBody();
    const ok = usePairingStore
      .getState()
      .acceptPairing({ ...body, device: { ...body.device, tenantId: null } } as never);
    expect(ok).toBe(false);
    expect(usePairingStore.getState().errorKind).toBe('unconfigured-gateway');
    expect(readDeviceCredential()).toBeNull();
  });
});
