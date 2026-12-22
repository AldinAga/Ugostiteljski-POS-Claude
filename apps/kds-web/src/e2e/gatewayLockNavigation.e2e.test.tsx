import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from 'react-router-dom';
import { AxiosError, type AxiosAdapter } from 'axios';
import client from '@/api/client';
import { Station } from '@/routes/Station';
import { Expo } from '@/routes/Expo';
import { useAuthStore } from '@/stores/authStore';
import { useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';

// A gateway 423 on the station screen, then the cook opens Expo. Only useBoardSync lifts a gateway
// lock, and Expo's GET never gets a gateway 423, so without the lift on leaving the station screen
// "Licenca je blokirana" would stay on Expo for good. Only the network is faked.
vi.mock('@/utils/wsAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/wsAuth')>()),
  openAuthenticatedWebSocket: vi.fn(async () => {
    throw new Error('Request failed with status code 503');
  }),
}));
vi.mock('@/utils/sound', () => ({
  playNewOrderSound: vi.fn(),
  playAlertSound: vi.fn(),
  installAudioUnlock: vi.fn(() => () => undefined),
}));

type Reply = { status: number; data?: unknown };
const gatewayLocked: Reply = {
  status: 423,
  data: { statusCode: 423, code: 'KDS_LICENCE_LOCKED', reasonCode: 'CLOCK_ROLLBACK' },
};
let boardReply: Reply = gatewayLocked;
// The cloud's verdict; an unknown body changes nothing (useLicenceStatus).
let statusReply: Reply = { status: 200, data: { state: 'VALID', reason: null } };
const originalAdapter = client.defaults.adapter;

const adapter: AxiosAdapter = async (config) => {
  const url = config.url ?? '';
  const reply: Reply =
    url === '/licence/status'
      ? statusReply
      : url === '/kds/board'
        ? boardReply
        : { status: 200, data: { orders: [] } };
  const response = { data: reply.data, status: reply.status, statusText: '', headers: {}, config };
  if (reply.status >= 400) {
    throw new AxiosError(`status ${reply.status}`, 'ERR_BAD_RESPONSE', config, null, response);
  }
  return response;
};

let navigate!: NavigateFunction;
function Nav() {
  navigate = useNavigate();
  return null;
}

function renderApp() {
  return render(
    <MemoryRouter initialEntries={['/station/s1']}>
      <Nav />
      <Routes>
        <Route path="/station/:stationId" element={<Station />} />
        <Route path="/expo" element={<Expo />} />
      </Routes>
    </MemoryRouter>
  );
}

const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const blockedBanner = () => screen.queryByText(/Licenca je blokirana/);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
  localStorage.clear();
  boardReply = gatewayLocked;
  statusReply = { status: 200, data: { state: 'VALID', reason: null } };
  client.defaults.adapter = adapter;
  useAuthStore.setState({ user: { tenantId: 't1' } as never });
  useSettingsStore.setState({ locationId: 'l1', fullscreen: false, soundEnabled: false });
  useKDSStore.getState().clearStation();
  useKDSStore.setState({ licenceLocked: null, licenceLockFromGateway: false });
});

afterEach(() => {
  cleanup();
  client.defaults.adapter = originalAdapter;
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('a gateway lock does not follow the cook off the station screen', () => {
  it('423 on the station, then Expo: no "Licenca je blokirana" once the cloud says VALID', async () => {
    renderApp();
    await tick(0);
    expect(blockedBanner()).toBeInTheDocument();
    expect(useKDSStore.getState().licenceLockFromGateway).toBe(true);

    await act(async () => navigate('/expo'));
    await tick(0);
    expect(useKDSStore.getState().licenceLocked).toBeNull();
    expect(blockedBanner()).toBeNull();

    // Back on the station a gateway that still refuses locks again: nothing was forgotten.
    await act(async () => navigate('/station/s1'));
    await tick(0);
    expect(blockedBanner()).toBeInTheDocument();
    expect(useKDSStore.getState().licenceLockFromGateway).toBe(true);
  });

  it('a cloud lock stays on Expo: leaving the station only lifts the gateway one', async () => {
    boardReply = { status: 402, data: { statusCode: 402, code: 'licence_blocked' } };
    statusReply = { status: 200, data: {} };
    renderApp();
    await tick(0);
    expect(blockedBanner()).toBeInTheDocument();

    await act(async () => navigate('/expo'));
    await tick(0);
    expect(useKDSStore.getState().licenceLocked).toBe('blocked');
    expect(blockedBanner()).toBeInTheDocument();
  });
});
