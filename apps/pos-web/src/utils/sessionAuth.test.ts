import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readDeviceCredential, saveDeviceCredential } from '@/utils/deviceCredential';
import {
  acceptSession,
  bootstrapSession,
  clearSessionMemory,
  getCsrfToken,
  notifyUnauthorized,
} from './sessionAuth';

const session = {
  id: 'employee-1',
  firstName: 'Ana',
  lastName: 'Anić',
  email: 'ana@example.com',
  tenantId: 'tenant-1',
  permissions: ['kds.read'],
  csrfToken: 'csrf-1',
};

describe('session bootstrap', () => {
  beforeEach(() => {
    clearSessionMemory();
    vi.restoreAllMocks();
  });

  it('is single-flight and keeps CSRF only in memory', async () => {
    let resolveFetch!: (value: Response) => void;
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => new Promise((resolve) => (resolveFetch = resolve)));

    const first = bootstrapSession();
    const second = bootstrapSession();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch(new Response(JSON.stringify(session), { status: 200 }));
    await expect(Promise.all([first, second])).resolves.toEqual([session, session]);
    expect(getCsrfToken()).toBe('csrf-1');
    expect(fetchMock).toHaveBeenCalledWith('/api/backend/auth/me', {
      method: 'GET',
      credentials: 'include',
      headers: { 'X-Client-Cookie-Capable': '1' },
      cache: 'no-store',
    });
  });

  it('re-fetches bootstrap after a cached anonymous result is followed by login', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(session), { status: 200 }));

    await expect(bootstrapSession()).resolves.toBeNull();
    acceptSession('login-csrf');
    await expect(bootstrapSession()).resolves.toEqual(session);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getCsrfToken()).toBe('csrf-1');
  });

  it('does not return a cached user after a request reports 401', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(session), { status: 200 }));

    await expect(bootstrapSession()).resolves.toEqual(session);
    notifyUnauthorized();
    await expect(bootstrapSession()).resolves.toBeNull();

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(getCsrfToken()).toBeNull();
  });
});

describe('session bootstrap on the gateway origin', () => {
  beforeEach(() => {
    clearSessionMemory();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('sends the device headers on the session probe', async () => {
    saveDeviceCredential({ deviceId: 'dev-1', credential: 'secret-1', tenantId: 't1' });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify(session), { status: 200 }));

    await bootstrapSession();

    const headers = fetchMock.mock.calls[0][1]?.headers as Record<string, string>;
    expect(headers['X-Device-ID']).toBe('dev-1');
    expect(headers['X-Device-Credential']).toBe('secret-1');
  });

  it('keeps the credential on a 503 without a terminal code, and clears an unlinked till', async () => {
    saveDeviceCredential({ deviceId: 'dev-1', credential: 'secret-1', tenantId: 't1' });
    const original = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: { ...original, pathname: '/tables', href: 'http://localhost/tables' },
    });
    try {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'Device check unavailable' }), { status: 503 })
      );
      await expect(bootstrapSession()).rejects.toThrow();
      expect(readDeviceCredential()).not.toBeNull();

      clearSessionMemory();
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'TERMINAL_NOT_LINKED', message: 'm' } }), {
          status: 503,
        })
      );
      expect(await bootstrapSession()).toBeNull();
      expect(readDeviceCredential()).toBeNull();
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        writable: true,
        value: original,
      });
    }
  });

  it('keeps the credential on TERMINAL_PENDING and fails with the Serbian message', async () => {
    saveDeviceCredential({ deviceId: 'dev-1', credential: 'secret-1', tenantId: 't1' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: 'TERMINAL_PENDING',
            message: 'Uređaj se još povezuje sa oblakom. Sačekajte malo.',
          },
        }),
        { status: 503 }
      )
    );
    await expect(bootstrapSession()).rejects.toThrow(
      'Uređaj se još povezuje sa oblakom. Sačekajte malo.'
    );
    expect(readDeviceCredential()).not.toBeNull();
  });

  it('does not call the cloud at all from an unpaired till', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    expect(await bootstrapSession()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
