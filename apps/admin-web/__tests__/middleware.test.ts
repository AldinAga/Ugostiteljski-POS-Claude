import { afterEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '../middleware';

const originalIdentity = process.env.PROXY_IDENTITY_ADMIN_WEB;

afterEach(() => {
  if (originalIdentity === undefined) delete process.env.PROXY_IDENTITY_ADMIN_WEB;
  else process.env.PROXY_IDENTITY_ADMIN_WEB = originalIdentity;
});

describe('admin proxy middleware', () => {
  it('denies any proxied central path before forwarding', () => {
    process.env.PROXY_IDENTITY_ADMIN_WEB = 'admin-secret';
    const response = middleware(
      new NextRequest('https://admin.example/api/backend/central/auth/me', {
        headers: { 'x-proxy-identity': 'spoofed' },
      })
    );

    expect(response.status).toBe(404);
    expect(response.headers.get('x-middleware-request-x-proxy-identity')).toBeNull();
  });

  it('replaces a client-supplied proxy identity with the server-only value', () => {
    process.env.PROXY_IDENTITY_ADMIN_WEB = 'admin-secret';
    const response = middleware(
      new NextRequest('https://admin.example/api/backend/auth/me', {
        headers: { 'x-proxy-identity': 'spoofed' },
      })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('x-middleware-request-x-proxy-identity')).toBe('admin-secret');
  });
});
