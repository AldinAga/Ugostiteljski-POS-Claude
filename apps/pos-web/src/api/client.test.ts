import { AxiosHeaders, type AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleApiError, withDeviceHeaders, withSessionHeaders } from './client';
import { readDeviceCredential, saveDeviceCredential } from '@/utils/deviceCredential';
import { takePairingNotice } from '@/utils/deviceRejected';
import { clearSessionMemory } from '@/utils/sessionAuth';

function request(method: string, url: string): InternalAxiosRequestConfig {
  return { method, url, headers: new AxiosHeaders() } as InternalAxiosRequestConfig;
}

describe('cloud API session headers', () => {
  beforeEach(() => {
    clearSessionMemory();
    vi.restoreAllMocks();
  });

  it('attaches the cookie-capable marker to every request', async () => {
    const config = await withSessionHeaders(request('get', '/catalog'));
    expect(config.headers.get('X-Client-Cookie-Capable')).toBe('1');
  });

  it('waits for bootstrap and attaches CSRF to mutations', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'e1',
          firstName: 'A',
          lastName: 'B',
          email: 'a@b.test',
          tenantId: 't1',
          permissions: [],
          csrfToken: 'csrf-123',
        }),
        { status: 200 }
      )
    );
    const config = await withSessionHeaders(request('patch', '/orders/1'));
    expect(config.headers.get('X-CSRF-Token')).toBe('csrf-123');
  });
});

describe('cloud API calls through the gateway', () => {
  beforeEach(() => {
    localStorage.clear();
    saveDeviceCredential({ deviceId: 'dev-1', credential: 'secret-1', tenantId: 't1' });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('sends device headers on cloud API calls in gateway mode', () => {
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
    const config = withDeviceHeaders(request('post', '/employees/verify-pin'));
    expect(config.headers.get('X-Device-ID')).toBe('dev-1');
    expect(config.headers.get('X-Device-Credential')).toBe('secret-1');
  });

  it('never sends the device credential to the cloud outside gateway mode', () => {
    const config = withDeviceHeaders(request('post', '/employees/verify-pin'));
    expect(config.headers.get('X-Device-Credential')).toBeFalsy();
  });
});

describe('a rejected device on a cloud API call', () => {
  const originalLocation = window.location;

  function rejected(status: number, data: unknown, url = '/orders'): AxiosError {
    return { isAxiosError: true, config: { url }, response: { status, data } } as AxiosError;
  }

  beforeEach(() => {
    localStorage.clear();
    saveDeviceCredential({ deviceId: 'dev-1', credential: 'secret-1', tenantId: 't1' });
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: { ...originalLocation, pathname: '/tables', href: 'http://localhost/tables' },
    });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: originalLocation,
    });
  });

  it('clears the credential and returns to the pairing screen', () => {
    handleApiError(
      rejected(401, { error: { code: 'DEVICE_UNAUTHORIZED', message: 'Valid X-Device-ID' } })
    );
    expect(readDeviceCredential()).toBeNull();
    expect(window.location.href).toBe('/pairing');
  });

  it('clears it when the cloud refuses the terminal (TERMINAL_REFUSED)', () => {
    handleApiError(
      rejected(401, { code: 'TERMINAL_REFUSED', message: 'Invalid device credential' })
    );
    expect(readDeviceCredential()).toBeNull();
  });

  it('keeps it on a 401 without a code, whatever its message says', () => {
    // The cloud sends this same text when the GATEWAY'S credential fails; that is not this till.
    handleApiError(rejected(401, { message: 'Invalid device credential' }));
    expect(readDeviceCredential()).not.toBeNull();
    handleApiError(rejected(401, { message: 'Unauthorized' }));
    expect(readDeviceCredential()).not.toBeNull();
  });

  it('keeps it on a 503 (a cloud outage is not a revoked till)', () => {
    handleApiError(rejected(503, { message: 'Device check unavailable' }));
    handleApiError(rejected(503, { error: { code: 'CLOUD_UNREACHABLE', message: 'x' } }));
    expect(readDeviceCredential()).not.toBeNull();
    expect(window.location.href).not.toBe('/pairing');
  });

  it('clears an unlinked till (TERMINAL_NOT_LINKED) and shows the gateway message on the code screen', () => {
    const message = 'Ovaj uređaj nije povezan sa oblakom. Zamolite menadžera da napravi novi kod.';
    handleApiError(rejected(503, { error: { code: 'TERMINAL_NOT_LINKED', message } }));
    expect(readDeviceCredential()).toBeNull();
    expect(window.location.href).toBe('/pairing');
    expect(takePairingNotice()).toBe(message);
    expect(takePairingNotice()).toBeNull();
  });

  it('keeps a till that is still being linked (TERMINAL_PENDING) and says why the call failed', () => {
    const error = rejected(503, {
      error: {
        code: 'TERMINAL_PENDING',
        message: 'Uređaj se još povezuje sa oblakom. Sačekajte malo.',
      },
    });
    handleApiError(error);
    expect(readDeviceCredential()).not.toBeNull();
    expect(window.location.href).not.toBe('/pairing');
    expect(error.message).toBe('Uređaj se još povezuje sa oblakom. Sačekajte malo.');
  });

  it('keeps the credential on a staff-login 401 (wrong PIN is not a dead till)', () => {
    handleApiError(rejected(401, { message: 'Unauthorized' }, '/employees/verify-pin'));
    expect(readDeviceCredential()).not.toBeNull();
    expect(window.location.href).not.toBe('/pairing');
  });
});
