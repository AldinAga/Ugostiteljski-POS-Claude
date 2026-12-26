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
import { LICENCE_STATUS_POLL_INTERVAL_MS } from '@/utils/licenceLock';

// A gateway 423 on the station screen, then the cook opens Expo: without the lift on leaving the
// station screen "Licenca je blokirana" would stay on Expo for good. Then Expo under the gateway's
// generic 423 (a blocked licence refuses every unlisted GET). Only the network is faked.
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
  isAudioLocked: vi.fn(() => false),
}));

type Reply = { status: number; data?: unknown };
const gatewayLocked: Reply = {
  status: 423,
  data: { statusCode: 423, code: 'KDS_LICENCE_LOCKED', reasonCode: 'CLOCK_ROLLBACK' },
};
let boardReply: Reply = gatewayLocked;
// The cloud's verdict; an unknown body changes nothing (useLicenceStatus).
let statusReply: Reply = { status: 200, data: { state: 'VALID', reason: null } };
let expoReply: Reply = { status: 200, data: { orders: [] } };
// The gateway's generic hard lock on an unlisted GET under a cancelled subscription.
const genericLocked: Reply = {
  status: 423,
  data: { error: 'Locked', reason: 'cancelled', reasonCode: 'ENTITLEMENT_EXPIRED' },
};
const originalAdapter = client.defaults.adapter;

const adapter: AxiosAdapter = async (config) => {
  const url = config.url ?? '';
  const reply: Reply =
    url === '/licence/status'
      ? statusReply
      : url === '/kds/board'
        ? boardReply
        : url === '/kds/expo'
          ? expoReply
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

function renderApp(at = '/station/s1') {
  return render(
    <MemoryRouter initialEntries={[at]}>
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
  expoReply = { status: 200, data: { orders: [] } };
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

describe("Expo under the gateway's generic 423 (blocked licence)", () => {
  const suspended: Reply = { status: 200, data: { state: 'EXPIRED', reason: 'suspended' } };
  const expiredBanner = () => screen.queryByText(/Licenca je istekla/);

  it('the 423 does not soften a block the status read set', async () => {
    useKDSStore.getState().setLicenceLocked('blocked');
    statusReply = suspended;
    expoReply = genericLocked;
    renderApp('/expo');
    await tick(0);
    expect(useKDSStore.getState().licenceLocked).toBe('blocked');
    expect(blockedBanner()).toBeInTheDocument();
    expect(expiredBanner()).toBeNull();
  });

  it('a 423 that arrives before the status read still lets the status block', async () => {
    statusReply = { status: 200, data: {} };
    expoReply = genericLocked;
    renderApp('/expo');
    await tick(0);
    expect(useKDSStore.getState().licenceLocked).toBe('expired');

    // Expo has no board read to lift a gateway lock, so the status read must stay in charge.
    statusReply = suspended;
    await tick(LICENCE_STATUS_POLL_INTERVAL_MS + 1000);
    expect(useKDSStore.getState().licenceLocked).toBe('blocked');
    expect(blockedBanner()).toBeInTheDocument();
  });
});
