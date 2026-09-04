import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { PROXY_IDENTITY_HEADER } from './session-auth.constants';
import { SessionCookieService } from './session-cookie.service';

describe('SessionCookieService per-app tenant cookies', () => {
  const service = new SessionCookieService(
    new ConfigService({
      appEnv: 'test',
      proxyIdentity: {
        posWeb: { identity: 'pos-secret', origin: 'http://localhost:8081' },
        kdsWeb: { identity: 'kds-secret', origin: 'http://localhost:8082' },
        adminWeb: { identity: 'admin-secret', origin: 'http://localhost:3001' },
      },
    })
  );

  function request(identity: string, cookie?: string): Pick<Request, 'headers'> {
    return { headers: { [PROXY_IDENTITY_HEADER]: identity, ...(cookie ? { cookie } : {}) } };
  }

  it('keeps POS, KDS, and admin sessions together in one same-host cookie jar', () => {
    const jar = new Map<string, string>();
    const response = {
      cookie: jest.fn((name: string, value: string) => {
        jar.set(name, value);
      }),
      clearCookie: jest.fn((name: string) => {
        jar.delete(name);
      }),
    } as unknown as Response;

    service.setTenant(request('pos-secret'), response, 'pos-token', 900);
    service.setTenant(request('kds-secret'), response, 'kds-token', 900);
    service.setTenant(request('admin-secret'), response, 'admin-token', 900);

    const cookie = Array.from(jar, ([name, value]) => `${name}=${value}`).join('; ');
    expect(service.readTenant(request('pos-secret', cookie))).toBe('pos-token');
    expect(service.readTenant(request('kds-secret', cookie))).toBe('kds-token');
    expect(service.readTenant(request('admin-secret', cookie))).toBe('admin-token');
    expect(Array.from(jar.keys()).sort()).toEqual([
      'admin_access_token',
      'kds_access_token',
      'pos_access_token',
    ]);

    service.clearTenant(request('kds-secret'), response);
    expect(jar.get('pos_access_token')).toBe('pos-token');
    expect(jar.get('admin_access_token')).toBe('admin-token');
    expect(jar.has('kds_access_token')).toBe(false);
  });
});
