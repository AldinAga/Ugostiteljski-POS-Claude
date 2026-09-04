import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ProxyIdentityGuard } from './proxy-identity.guard';
import { ProxyIdentityService } from './proxy-identity.service';
import { COOKIE_CAPABLE_HEADER, PROXY_IDENTITY_HEADER } from './session-auth.constants';

function context(request: any): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

function create(enforcementEnabled: boolean) {
  const service = new ProxyIdentityService(
    new ConfigService({
      proxyIdentity: {
        enforcementEnabled,
        posWeb: { identity: 'pos-secret', origin: 'https://pos.example.test' },
        kdsWeb: { identity: 'kds-secret', origin: 'https://kds.example.test' },
        adminWeb: { identity: 'admin-secret', origin: 'https://admin.example.test' },
        centralAdminWeb: {
          identity: 'central-secret',
          origin: 'https://central.example.test',
        },
      },
    })
  );
  return { service, guard: new ProxyIdentityGuard(service) };
}

describe('ProxyIdentityGuard route-class matrix', () => {
  it('does not reject headerless or mismatched requests while rollout enforcement is disabled', () => {
    const { guard } = create(false);
    expect(
      guard.canActivate(context({ originalUrl: '/api/v1/central/auth/me', headers: {} }))
    ).toBe(true);
    expect(
      guard.canActivate(
        context({
          originalUrl: '/api/v1/central/auth/me',
          headers: { [PROXY_IDENTITY_HEADER]: 'pos-secret' },
        })
      )
    ).toBe(true);
  });

  it.each([
    ['/api/v1/central/auth/me', 'central-secret'],
    ['/api/v1/auth/me', 'pos-secret'],
    ['/api/v1/auth/me', 'kds-secret'],
    ['/api/v1/auth/me', 'admin-secret'],
  ])('allows %s for its authorized proxy identity', (originalUrl, identity) => {
    const { guard } = create(true);
    expect(
      guard.canActivate(context({ originalUrl, headers: { [PROXY_IDENTITY_HEADER]: identity } }))
    ).toBe(true);
  });

  it.each([
    ['/api/v1/central/auth/me', 'pos-secret'],
    ['/api/v1/auth/me', 'central-secret'],
    ['/api/v1/central/auth/me', 'unknown-secret'],
    ['/api/v1/auth/me', 'unknown-secret'],
  ])('rejects %s for wrong/unknown identity %s', (originalUrl, identity) => {
    const { guard } = create(true);
    expect(() =>
      guard.canActivate(context({ originalUrl, headers: { [PROXY_IDENTITY_HEADER]: identity } }))
    ).toThrow(ForbiddenException);
  });

  it('allows a headerless tenant request but rejects a headerless central request when enabled', () => {
    const { guard } = create(true);
    expect(guard.canActivate(context({ originalUrl: '/api/v1/auth/me', headers: {} }))).toBe(true);
    expect(() =>
      guard.canActivate(context({ originalUrl: '/api/v1/central/auth/me', headers: {} }))
    ).toThrow(ForbiddenException);
  });

  it('rejects app A proxy identity paired with app B browser Origin', () => {
    const { guard } = create(true);
    expect(() =>
      guard.canActivate(
        context({
          originalUrl: '/api/v1/auth/me',
          headers: {
            [PROXY_IDENTITY_HEADER]: 'pos-secret',
            origin: 'https://kds.example.test',
          },
        })
      )
    ).toThrow(ForbiddenException);
  });

  it('requires both a route-valid identity and the exact cookie-capable marker', () => {
    const { service } = create(false);
    const base = { originalUrl: '/api/v1/auth/login', url: '', headers: {} as any };

    expect(service.isCookieCapable(base)).toBe(false);
    expect(
      service.isCookieCapable({
        ...base,
        headers: { [PROXY_IDENTITY_HEADER]: 'pos-secret' },
      })
    ).toBe(false);
    expect(
      service.isCookieCapable({
        ...base,
        headers: {
          [PROXY_IDENTITY_HEADER]: 'pos-secret',
          [COOKIE_CAPABLE_HEADER]: '1',
        },
      })
    ).toBe(true);
  });
});
