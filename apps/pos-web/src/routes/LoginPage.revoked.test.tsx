import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

const cloud = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: cloud }));

import { LoginPage } from './LoginPage';
import { readDeviceCredential, saveDeviceCredential } from '@/utils/deviceCredential';
import { DEVICE_LIVENESS_INTERVAL_MS } from '@/hooks/useDeviceLivenessPoll';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The bodies are the ones the real servers send: the gateway's own default-deny answer nests the
// code under `error` (device-auth.ts); the cloud guard throws UnauthorizedException({code,
// message}), which Nest serialises with the code at the top level (gateway-terminal.guard.ts);
// the gateway's cloud-proxy answers 503 with `error.code`; a PIN screen with no staff session
// gets a plain 401 from the cloud with no code at all.
const GATEWAY_DENY = { error: { code: 'DEVICE_UNAUTHORIZED', message: 'Uređaj nije priznat.' } };
const CLOUD_REFUSED = { code: 'TERMINAL_REFUSED', message: 'Invalid device credential' };
const PENDING = {
  error: {
    code: 'TERMINAL_PENDING',
    message: 'Uređaj se još povezuje sa oblakom. Sačekajte malo.',
  },
};
const NO_SESSION = { message: 'Unauthorized', statusCode: 401 };

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const spyOnFetch = () => vi.spyOn(globalThis, 'fetch');

describe('an idle till on the PIN screen (gateway)', () => {
  const originalLocation = window.location;
  let host: HTMLDivElement;
  let root: Root | null = null;
  let fetchMock: ReturnType<typeof spyOnFetch>;

  async function mount() {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <LoginPage />
        </MemoryRouter>
      );
    });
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
    vi.useFakeTimers();
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
    localStorage.clear();
    sessionStorage.clear();
    saveDeviceCredential({ deviceId: 'dev-1', credential: 'c'.repeat(64), tenantId: 'tenant-1' });
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: { ...originalLocation, pathname: '/login', href: 'http://localhost/login' },
    });
    fetchMock = spyOnFetch();
  });

  afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    host?.remove();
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

  it('does not call anything before the first interval, then sends the device headers', async () => {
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
    ['the gateway no longer knowing the device (DEVICE_UNAUTHORIZED)', 401, GATEWAY_DENY],
    [
      'a till the gateway never linked (TERMINAL_NOT_LINKED)',
      503,
      { error: { code: 'TERMINAL_NOT_LINKED', message: 'm' } },
    ],
  ])('goes back to the code screen on %s', async (_label, status, body) => {
    fetchMock.mockResolvedValue(answer(status, body));
    await mount();
    await tick(DEVICE_LIVENESS_INTERVAL_MS);
    expect(readDeviceCredential()).toBeNull();
    expect(window.location.href).toBe('/pairing');
  });

  it('keeps the credential on a 503 from a cloud outage and keeps polling', async () => {
    fetchMock.mockResolvedValue(answer(503, { message: 'Service Unavailable' }));
    await mount();
    await tick(DEVICE_LIVENESS_INTERVAL_MS * 3);
    expect(readDeviceCredential()).not.toBeNull();
    expect(window.location.href).toBe('http://localhost/login');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps the credential on TERMINAL_PENDING', async () => {
    fetchMock.mockResolvedValue(answer(503, PENDING));
    await mount();
    await tick(DEVICE_LIVENESS_INTERVAL_MS);
    expect(readDeviceCredential()).not.toBeNull();
    expect(window.location.href).toBe('http://localhost/login');
  });

  it('keeps the credential on a 401 without a code (no staff session is the normal state)', async () => {
    fetchMock.mockResolvedValue(answer(401, NO_SESSION));
    await mount();
    await tick(DEVICE_LIVENESS_INTERVAL_MS);
    expect(readDeviceCredential()).not.toBeNull();
    expect(window.location.href).toBe('http://localhost/login');
  });

  it('keeps the credential when the request itself fails (gateway unreachable)', async () => {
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
    act(() => root!.unmount());
    root = null;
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

  it('does not poll for a till that holds no credential', async () => {
    localStorage.clear();
    await mount();
    await tick(DEVICE_LIVENESS_INTERVAL_MS * 3);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the PIN screen outside the gateway', () => {
  it('never polls', async () => {
    vi.useFakeTimers();
    localStorage.clear();
    const spy = vi.spyOn(globalThis, 'fetch');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <LoginPage />
        </MemoryRouter>
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEVICE_LIVENESS_INTERVAL_MS * 3);
    });
    expect(spy).not.toHaveBeenCalled();
    act(() => root.unmount());
    host.remove();
    spy.mockRestore();
    vi.useRealTimers();
  });
});
