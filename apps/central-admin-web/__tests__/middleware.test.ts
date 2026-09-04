import { afterEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '../middleware';

const originalIdentity = process.env.PROXY_IDENTITY_CENTRAL_ADMIN_WEB;

afterEach(() => {
  if (originalIdentity === undefined) delete process.env.PROXY_IDENTITY_CENTRAL_ADMIN_WEB;
  else process.env.PROXY_IDENTITY_CENTRAL_ADMIN_WEB = originalIdentity;
});

describe('central proxy middleware', () => {
  it('replaces a client-supplied proxy identity with the server-only value', () => {
    process.env.PROXY_IDENTITY_CENTRAL_ADMIN_WEB = 'central-secret';
    const response = middleware(
      new NextRequest('https://central.example/api/backend/auth/me', {
        headers: { 'x-proxy-identity': 'spoofed' },
      })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('x-middleware-request-x-proxy-identity')).toBe('central-secret');
  });

  it('fails closed when the server-only identity is missing', () => {
    delete process.env.PROXY_IDENTITY_CENTRAL_ADMIN_WEB;
    const response = middleware(new NextRequest('https://central.example/api/backend/auth/me'));
    expect(response.status).toBe(503);
  });
});
