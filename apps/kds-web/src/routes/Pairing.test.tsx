import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const gateway = vi.hoisted(() => ({ post: vi.fn() }));
const startPage = vi.hoisted(() => ({
  goToStartPage: vi.fn(),
  buildHandbackUrl: vi.fn(() => null as string | null),
}));

vi.mock('@/api/gatewayClient', () => ({
  gatewayClient: gateway,
  PAIRING_VERIFY_PATH: '/api/pairing/verify',
  PAIRING_REDEEM_PATH: '/api/pairing/redeem',
}));
vi.mock('@/utils/startPage', () => startPage);

import { Login } from './Login';
import { App } from '@/App';
import { AuthProvider } from '@/components/AuthProvider';
import { usePairingStore } from '@/stores/pairingStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useAuthStore } from '@/stores/authStore';
import { readDeviceCredential } from '@/utils/deviceCredential';

const CLOUD_CODE = 'ABCD2345';

function redeemResponse(over: Record<string, unknown> = {}) {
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

/** The approval screen comes first; a code is typed after "Imam kod". */
async function typeCode(value: string) {
  const useCode = screen.queryByRole('button', { name: 'Imam kod' });
  if (useCode) fireEvent.click(useCode);
  fireEvent.change(await screen.findByLabelText('Kod'), { target: { value } });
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

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('kitchen screen pairing (gateway mode)', () => {
  it('gateway mode asks to be approved and shows the number, not email', async () => {
    renderLogin();
    expect(await screen.findByRole('heading', { name: 'Čeka odobrenje' })).toBeInTheDocument();
    expect(await screen.findByText('48 21 73')).toBeInTheDocument();
    expect(screen.getByText('Broj za proveru')).toBeInTheDocument();
    expect(
      screen.getByText('Vlasnik ili menadžer treba da odobri ovaj uređaj u Upravljanju lokalom.')
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/pairing/requests',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ deviceType: 'kds' }) })
    );
    expect(screen.queryByLabelText('Kod')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Email')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Lozinka')).not.toBeInTheDocument();
  });

  it('"Imam kod" still opens Unesite kod until codes are retired', async () => {
    renderLogin();
    fireEvent.click(await screen.findByRole('button', { name: 'Imam kod' }));
    expect(screen.getByRole('heading', { name: 'Unesite kod' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Zatražite odobrenje' }));
    expect(await screen.findByRole('heading', { name: 'Čeka odobrenje' })).toBeInTheDocument();
  });

  it('the public /pairing route is the same screen (the start page links to it)', async () => {
    render(
      <MemoryRouter initialEntries={['/pairing']}>
        <App />
      </MemoryRouter>
    );
    expect(await screen.findByRole('heading', { name: 'Čeka odobrenje' })).toBeInTheDocument();
  });

  it('pairing screen routes 6 digits to verify and 8 characters to redeem', async () => {
    gateway.post.mockResolvedValue(redeemResponse());
    renderLogin();

    await typeCode('123456');
    fireEvent.click(screen.getByRole('button', { name: 'Poveži ekran' }));
    await waitFor(() => expect(gateway.post).toHaveBeenCalledTimes(1));
    expect(gateway.post).toHaveBeenLastCalledWith('/api/pairing/verify', {
      code: '123456',
      deviceType: 'kds',
    });
  });

  it('sends an 8 character code, typed with a dash and in lower case, to redeem', async () => {
    gateway.post.mockResolvedValue(redeemResponse());
    renderLogin();

    await typeCode('abcd-2345');
    fireEvent.click(screen.getByRole('button', { name: 'Poveži ekran' }));
    await waitFor(() => expect(gateway.post).toHaveBeenCalledTimes(1));
    expect(gateway.post).toHaveBeenLastCalledWith('/api/pairing/redeem', { code: CLOUD_CODE });
  });

  it('sends nothing for something that is no code at all', async () => {
    renderLogin();
    await typeCode('12345');
    expect(screen.getByRole('button', { name: 'Poveži ekran' })).toBeDisabled();
    expect(gateway.post).not.toHaveBeenCalled();
  });

  it('stores the credential, the location and the station from the claim', async () => {
    gateway.post.mockResolvedValue(redeemResponse({ kitchenStationId: 'station-9' }));
    renderLogin();

    await typeCode(CLOUD_CODE);
    fireEvent.click(screen.getByRole('button', { name: 'Poveži ekran' }));

    await screen.findByText('DASHBOARD');
    expect(readDeviceCredential()).toMatchObject({
      deviceId: 'dev-1',
      tenantId: 'tenant-1',
      locatorToken: 'loc-token',
    });
    expect(useSettingsStore.getState().kitchenStationId).toBe('station-9');
    expect(useSettingsStore.getState().locationId).toBe('loc-1');
  });

  it('a code for a till stores nothing and says so, staying on Unesite kod', async () => {
    gateway.post.mockResolvedValue(redeemResponse({ deviceType: 'pos' }));
    renderLogin();

    await typeCode(CLOUD_CODE);
    fireEvent.click(screen.getByRole('button', { name: 'Poveži ekran' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Ovaj kod je za kasu. U Upravljanju lokalom napravite kod za kuhinjski ekran.'
    );
    expect(readDeviceCredential()).toBeNull();
    expect(screen.getByRole('heading', { name: 'Unesite kod' })).toBeInTheDocument();
  });

  it('a 6-digit till code is refused by the gateway: nothing stored, no advice to go online', async () => {
    gateway.post.mockRejectedValue({
      isAxiosError: true,
      response: {
        status: 400,
        headers: {},
        data: {
          error: {
            code: 'DEVICE_TYPE_MISMATCH',
            message: 'Ovaj kod je za kasu. Napravite kod za kuhinjski ekran.',
          },
        },
      },
    });
    renderLogin();

    await typeCode('123456');
    fireEvent.click(screen.getByRole('button', { name: 'Poveži ekran' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Ovaj kod je za kasu. Napravite kod za kuhinjski ekran.'
    );
    expect(readDeviceCredential()).toBeNull();
  });

  it('a 6-digit answer that says till stores nothing either (an older gateway)', async () => {
    gateway.post.mockResolvedValue(redeemResponse({ deviceType: 'pos' }));
    renderLogin();

    await typeCode('123456');
    fireEvent.click(screen.getByRole('button', { name: 'Poveži ekran' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Ovaj kod je za kasu. Napravite kod za kuhinjski ekran.'
    );
    expect(readDeviceCredential()).toBeNull();
  });

  it('submits a code from the address (#kod=) at once and removes it from the address', async () => {
    gateway.post.mockResolvedValue(redeemResponse());
    window.history.replaceState(null, '', `/login#kod=${CLOUD_CODE}`);
    renderLogin();

    await waitFor(() => expect(gateway.post).toHaveBeenCalledTimes(1));
    expect(gateway.post).toHaveBeenCalledWith('/api/pairing/redeem', { code: CLOUD_CODE });
    expect(window.location.hash).toBe('');
  });

  it('hands the address to the cloud start page once, when there is one', async () => {
    gateway.post.mockResolvedValue(redeemResponse());
    startPage.buildHandbackUrl.mockReturnValue('https://cloud.example/uredjaj#sacuvaj=abc');
    renderLogin();

    await typeCode(CLOUD_CODE);
    fireEvent.click(screen.getByRole('button', { name: 'Poveži ekran' }));

    await waitFor(() => expect(startPage.goToStartPage).toHaveBeenCalledTimes(1));
    expect(startPage.goToStartPage).toHaveBeenCalledWith(
      'https://cloud.example/uredjaj#sacuvaj=abc'
    );
  });

  it('masks a gateway message that names an admin', async () => {
    gateway.post.mockRejectedValue({
      response: {
        status: 503,
        data: { error: { code: 'GATEWAY_NOT_LINKED', message: 'Povežite ga na admin stranici.' } },
      },
    });
    renderLogin();
    await typeCode(CLOUD_CODE);
    fireEvent.click(screen.getByRole('button', { name: 'Poveži ekran' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).not.toMatch(/admin/i);
    expect(alert.textContent).toContain('Upravljanju lokalom');
  });
});
