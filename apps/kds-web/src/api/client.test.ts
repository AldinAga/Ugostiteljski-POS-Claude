import { AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AxiosError } from 'axios';
import { handleApiError, withSessionHeaders } from './client';
import { clearSessionMemory } from '@/utils/sessionAuth';
import { readDeviceCredential, saveDeviceCredential } from '@/utils/deviceCredential';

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

describe('a screen still being linked to the cloud', () => {
  beforeEach(() => {
    localStorage.clear();
    saveDeviceCredential({ deviceId: 'dev-1', credential: 'c'.repeat(64), tenantId: 't-1' });
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
  });

  afterEach(() => vi.unstubAllEnvs());

  it('keeps its credential on TERMINAL_PENDING and carries the Serbian message', () => {
    const error = {
      isAxiosError: true,
      message: 'Request failed with status code 503',
      response: {
        status: 503,
        data: {
          error: {
            code: 'TERMINAL_PENDING',
            message: 'Uređaj se još povezuje sa oblakom. Sačekajte malo.',
          },
        },
      },
    } as AxiosError;

    handleApiError(error);

    expect(readDeviceCredential()).not.toBeNull();
    expect(error.message).toBe('Uređaj se još povezuje sa oblakom. Sačekajte malo.');
  });
});
