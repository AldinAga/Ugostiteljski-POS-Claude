import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { saveDeviceCredential, readDeviceCredential } from './deviceCredential';
import { bootstrapSession, clearSessionMemory } from './sessionAuth';
import { openAuthenticatedWebSocket } from './wsAuth';
import { withSessionHeaders } from '@/api/client';

/** What the kitchen screen sends behind the gateway: the device credential, never a session. */

const sockets: string[] = [];

beforeEach(() => {
  vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
  localStorage.clear();
  sessionStorage.clear();
  clearSessionMemory();
  saveDeviceCredential({ deviceId: 'dev-1', credential: 'secret-cred', tenantId: 't-1' });
  sockets.length = 0;
  class FakeSocket {
    constructor(url: string) {
      sockets.push(url);
    }
  }
  vi.stubGlobal('WebSocket', FakeSocket);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('gateway mode requests', () => {
  it('sends the device headers on API calls, with no cookie flag and no CSRF probe', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const config = { method: 'post', url: '/kds/items/1/bump', headers: new AxiosHeaders() };

    const out = await withSessionHeaders(config as unknown as InternalAxiosRequestConfig);

    expect(out.headers.get('X-Device-ID')).toBe('dev-1');
    expect(out.headers.get('X-Device-Credential')).toBe('secret-cred');
    expect(out.headers.get('X-CSRF-Token')).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('has no session to probe, so it never asks /auth/me', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    expect(await bootstrapSession()).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('opens the socket with a fresh gateway ticket in the address and the cloud ticket in the frame', async () => {
    const fetchSpy = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () =>
        url === '/api/ws-ticket' ? { ticket: 'gw-ticket' } : { ticket: 'cloud-ticket' },
    }));
    vi.stubGlobal('fetch', fetchSpy);

    const { ticket } = await openAuthenticatedWebSocket('ws://192.168.1.50:3100/ws/kds');

    expect(ticket).toBe('cloud-ticket');
    expect(sockets).toEqual(['ws://192.168.1.50:3100/ws/kds?ticket=gw-ticket']);
    const calls = fetchSpy.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([url]) => url)).toEqual(['/api/backend/auth/ws-ticket', '/api/ws-ticket']);
    for (const [, init] of calls) {
      expect(init.headers).toMatchObject({
        'X-Device-ID': 'dev-1',
        'X-Device-Credential': 'secret-cred',
      });
    }
  });

  it('a refused terminal clears itself instead of retrying', async () => {
    window.history.replaceState(null, '', '/login');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 401,
        clone() {
          return this;
        },
        json: async () => ({ code: 'TERMINAL_REFUSED', message: 'Invalid device credential' }),
      }))
    );

    await expect(openAuthenticatedWebSocket('ws://x/ws/kds')).rejects.toThrow();

    expect(readDeviceCredential()).toBeNull();
    window.history.replaceState(null, '', '/');
  });

  it('keeps the credential when the cloud is merely down (503 without a code)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 503,
        clone() {
          return this;
        },
        json: async () => ({ message: 'Service Unavailable' }),
      }))
    );

    await expect(openAuthenticatedWebSocket('ws://x/ws/kds')).rejects.toThrow();

    expect(readDeviceCredential()).not.toBeNull();
  });

  it('keeps the credential and says so while the screen is still being linked (TERMINAL_PENDING)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 503,
        clone() {
          return this;
        },
        json: async () => ({
          error: {
            code: 'TERMINAL_PENDING',
            message: 'Uređaj se još povezuje sa oblakom. Sačekajte malo.',
          },
        }),
      }))
    );

    await expect(openAuthenticatedWebSocket('ws://x/ws/kds')).rejects.toThrow(
      'Uređaj se još povezuje sa oblakom. Sačekajte malo.'
    );

    expect(readDeviceCredential()).not.toBeNull();
  });
});
