import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const stations = vi.hoisted(() => ({ getAll: vi.fn() }));
vi.mock('@/api/endpoints', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/endpoints')>()),
  stationApi: stations,
}));

import { Dashboard } from './Dashboard';
import { useSettingsStore } from '@/stores/settingsStore';
import { readDeviceCredential, saveDeviceCredential } from '@/utils/deviceCredential';
import { DEVICE_LIVENESS_INTERVAL_MS } from '@/hooks/useDeviceLivenessPoll';

// Bodies as the real servers send them: the gateway's own default-deny answer nests the code under
// `error` (device-auth.ts); the cloud guard throws UnauthorizedException({code, message}), which
// Nest serialises with the code at the top level (gateway-terminal.guard.ts); the gateway proxy's
// 503 nests it under `error` (cloud-proxy.ts).
const GATEWAY_DENY = { error: { code: 'DEVICE_UNAUTHORIZED', message: 'Uređaj nije priznat.' } };
const CLOUD_REFUSED = { code: 'TERMINAL_REFUSED', message: 'Invalid device credential' };
const NOT_LINKED = { error: { code: 'TERMINAL_NOT_LINKED', message: 'm' } };
const PENDING = {
  error: {
    code: 'TERMINAL_PENDING',
    message: 'Uređaj se još povezuje sa oblakom. Sačekajte malo.',
  },
};
const NO_SESSION = { message: 'Unauthorized', statusCode: 401 };

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const spyOnFetch = () => vi.spyOn(globalThis, 'fetch');

describe('an idle kitchen screen on the station picker (gateway)', () => {
  const originalLocation = window.location;
  let fetchMock: ReturnType<typeof spyOnFetch>;
  let unmount: (() => void) | null = null;

  async function mount() {
    const view = render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <Routes>
          <Route path="/dashboard" element={<Dashboard />} />
        </Routes>
      </MemoryRouter>
    );
    unmount = view.unmount;
    await screen.findByRole('heading', { name: 'Izaberite stanicu' });
  }

  async function tick(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  function setHidden(hidden: boolean) {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
    localStorage.clear();
    sessionStorage.clear();
    saveDeviceCredential({ deviceId: 'dev-1', credential: 'c'.repeat(64), tenantId: 'tenant-1' });
    stations.getAll.mockReset().mockResolvedValue([]);
    useSettingsStore.setState({ locationId: 'loc-1', kitchenStationId: null });
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: { ...originalLocation, pathname: '/dashboard', href: 'http://localhost/dashboard' },
    });
    fetchMock = spyOnFetch();
  });

  afterEach(() => {
    unmount?.();
    unmount = null;
    setHidden(false);
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: originalLocation,
    });
    vi.unstubAllEnvs();
    vi.useRealTimers();
    fetchMock.mockRestore();
  });

  it('polls well inside one heartbeat (45 s)', () => {
    expect(DEVICE_LIVENESS_INTERVAL_MS).toBeLessThanOrEqual(30_000);
  });

  it('asks nothing before the first interval, then sends the device headers', async () => {
    fetchMock.mockResolvedValue(answer(401, NO_SESSION));
    await mount();
    expect(fetchMock).not.toHaveBeenCalled();
    await tick(DEVICE_LIVENESS_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/backend/auth/me');
    const headers = init.headers as Record<string, string>;
    expect(headers['X-Device-ID']).toBe('dev-1');
    expect(headers['X-Device-Credential']).toBe('c'.repeat(64));
  });

  it.each([
    ['the cloud refusing the terminal (TERMINAL_REFUSED)', 401, CLOUD_REFUSED],
    ['the gateway no longer knowing the screen (DEVICE_UNAUTHORIZED)', 401, GATEWAY_DENY],
    ['a screen the gateway never linked (TERMINAL_NOT_LINKED)', 503, NOT_LINKED],
  ])('goes back to the code screen on %s', async (_label, status, body) => {
    fetchMock.mockResolvedValue(answer(status, body));
    await mount();
    await tick(DEVICE_LIVENESS_INTERVAL_MS);
    expect(readDeviceCredential()).toBeNull();
    expect(window.location.href).toBe('/login');
  });

  it('keeps the credential on a 503 from a cloud outage and keeps polling', async () => {
    fetchMock.mockResolvedValue(answer(503, { message: 'Service Unavailable' }));
    await mount();
    await tick(DEVICE_LIVENESS_INTERVAL_MS * 3);
    expect(readDeviceCredential()).not.toBeNull();
    expect(window.location.href).toBe('http://localhost/dashboard');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps the credential on TERMINAL_PENDING', async () => {
    fetchMock.mockResolvedValue(answer(503, PENDING));
    await mount();
    await tick(DEVICE_LIVENESS_INTERVAL_MS);
    expect(readDeviceCredential()).not.toBeNull();
    expect(window.location.href).toBe('http://localhost/dashboard');
  });

  it('keeps the credential on a 401 without a code', async () => {
    fetchMock.mockResolvedValue(answer(401, NO_SESSION));
    await mount();
    await tick(DEVICE_LIVENESS_INTERVAL_MS);
    expect(readDeviceCredential()).not.toBeNull();
    expect(window.location.href).toBe('http://localhost/dashboard');
  });

  it('keeps the credential when the request itself fails', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await mount();
    await tick(DEVICE_LIVENESS_INTERVAL_MS * 2);
    expect(readDeviceCredential()).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stops polling when the screen unmounts', async () => {
    fetchMock.mockResolvedValue(answer(401, NO_SESSION));
    await mount();
    await tick(DEVICE_LIVENESS_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    unmount?.();
    unmount = null;
    await tick(DEVICE_LIVENESS_INTERVAL_MS * 5);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not poll while the tab is hidden, and checks at once when it is shown again', async () => {
    fetchMock.mockResolvedValue(answer(401, NO_SESSION));
    await mount();
    setHidden(true);
    await tick(DEVICE_LIVENESS_INTERVAL_MS * 4);
    expect(fetchMock).not.toHaveBeenCalled();
    setHidden(false);
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not poll for a screen that holds no credential', async () => {
    localStorage.clear();
    await mount();
    await tick(DEVICE_LIVENESS_INTERVAL_MS * 3);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not poll once the screen has its station (it moves to the board)', async () => {
    useSettingsStore.setState({ kitchenStationId: 'st-1' });
    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <Routes>
          <Route path="/dashboard" element={<Dashboard />} />
          <Route path="/station/:stationId" element={<div>BOARD</div>} />
        </Routes>
      </MemoryRouter>
    );
    await screen.findByText('BOARD');
    await tick(DEVICE_LIVENESS_INTERVAL_MS * 3);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the station list outside the gateway', () => {
  it('never polls', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.clear();
    stations.getAll.mockReset().mockResolvedValue([]);
    useSettingsStore.setState({ locationId: 'loc-1', kitchenStationId: null });
    const spy = vi.spyOn(globalThis, 'fetch');
    const view = render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <Routes>
          <Route path="/dashboard" element={<Dashboard />} />
        </Routes>
      </MemoryRouter>
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEVICE_LIVENESS_INTERVAL_MS * 3);
    });
    expect(spy).not.toHaveBeenCalled();
    view.unmount();
    spy.mockRestore();
    vi.useRealTimers();
  });
});
