import { AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withSessionHeaders } from './client';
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
