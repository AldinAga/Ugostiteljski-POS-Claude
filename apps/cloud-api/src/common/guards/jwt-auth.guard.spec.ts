import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { JwtAuthGuard } from './jwt-auth.guard';
import { AuthTokenService } from '../../modules/auth/auth-token.service';
import { MetricsService } from '../../modules/metrics/metrics.service';
import { SessionCookieService } from '../auth';

function mockContext(request: any, _skipAuth = false): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => ({}),
    getClass: () => ({}),
  } as unknown as ExecutionContext;
}

describe('JwtAuthGuard', () => {
  let tokenService: jest.Mocked<AuthTokenService>;
  let reflector: Reflector;
  let metricsService: jest.Mocked<MetricsService>;
  let guard: JwtAuthGuard;
  let sessionCookies: jest.Mocked<SessionCookieService>;

  beforeEach(() => {
    tokenService = { verifyAccessToken: jest.fn() } as any;
    reflector = new Reflector();
    metricsService = { recordAuthFailure: jest.fn() } as any;
    sessionCookies = { readTenant: jest.fn().mockReturnValue(null) } as any;
    guard = new JwtAuthGuard(reflector, tokenService, metricsService, sessionCookies);
  });

  it('allows a request with a valid token and matching tenantId', async () => {
    tokenService.verifyAccessToken.mockReturnValue({
      employeeId: 'emp-1',
      tenantId: 'tenant-1',
      tokenType: 'access',
      jti: 'jti-1',
    });
    const request: any = { headers: { authorization: 'Bearer valid-token' }, tenantId: 'tenant-1' };
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(false);

    const result = await guard.canActivate(mockContext(request));

    expect(result).toBe(true);
    expect(request.employeeId).toBe('emp-1');
    expect(request.tenantId).toBe('tenant-1');
    expect(request.authMethod).toBe('bearer');
    expect(request.jti).toBe('jti-1');
  });

  it('carries the token issue time from a really issued token onto the request', async () => {
    // Real signing and verifying, no mock: the claim `iat` must survive verifyAccessToken and the
    // guard, because key creation compares it with the account's last change.
    const real = new AuthTokenService(new JwtService({ secret: 'test-secret-do-not-use-in-prod' }));
    const realGuard = new JwtAuthGuard(reflector, real, metricsService, sessionCookies);
    const before = Math.floor(Date.now() / 1000);
    const { token } = real.issueAccessToken('emp-1', 'tenant-1');
    const after = Math.floor(Date.now() / 1000);
    const request: any = { headers: { authorization: `Bearer ${token}` }, tenantId: 'tenant-1' };
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(false);

    await realGuard.canActivate(mockContext(request));

    expect(typeof request.tokenIssuedAt).toBe('number');
    expect(request.tokenIssuedAt).toBeGreaterThanOrEqual(before);
    expect(request.tokenIssuedAt).toBeLessThanOrEqual(after);
  });

  it('leaves the issue time undefined for a token that has none', async () => {
    const jwt = new JwtService({ secret: 'test-secret-do-not-use-in-prod' });
    const real = new AuthTokenService(jwt);
    const realGuard = new JwtAuthGuard(reflector, real, metricsService, sessionCookies);
    const token = jwt.sign(
      { employeeId: 'emp-1', tenantId: 'tenant-1', tokenType: 'access', jti: 'j' },
      { noTimestamp: true, expiresIn: 60 }
    );
    const request: any = { headers: { authorization: `Bearer ${token}` }, tenantId: 'tenant-1' };
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(false);
    await realGuard.canActivate(mockContext(request));
    expect(request.tokenIssuedAt).toBeUndefined();
  });

  it('rejects a request with no Authorization header', async () => {
    const request: any = { headers: {}, tenantId: 'tenant-1' };
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(false);
    await expect(guard.canActivate(mockContext(request))).rejects.toThrow(UnauthorizedException);
  });

  it('rejects an invalid/expired token', async () => {
    tokenService.verifyAccessToken.mockReturnValue(null);
    const request: any = { headers: { authorization: 'Bearer bad-token' }, tenantId: 'tenant-1' };
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(false);
    await expect(guard.canActivate(mockContext(request))).rejects.toThrow(UnauthorizedException);
  });

  it('uses a verified cookie when no Bearer header is present', async () => {
    sessionCookies.readTenant.mockReturnValue('cookie-token');
    tokenService.verifyAccessToken.mockReturnValue({
      employeeId: 'emp-1',
      tenantId: 'tenant-A',
      tokenType: 'access',
      jti: 'jti-cookie',
    });
    const request: any = { headers: { cookie: 'tenant_access_token=cookie-token' } };
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(false);
    await expect(guard.canActivate(mockContext(request))).resolves.toBe(true);
    expect(request).toMatchObject({
      employeeId: 'emp-1',
      tenantId: 'tenant-A',
      authMethod: 'cookie',
      jti: 'jti-cookie',
    });
  });

  it('allows a @SkipAuth() route through without a token', async () => {
    const request: any = { headers: {} };
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(true);
    const result = await guard.canActivate(mockContext(request));
    expect(result).toBe(true);
  });

  it('sets request.guestTableId from a QR-guest token claim', async () => {
    tokenService.verifyAccessToken.mockReturnValue({
      employeeId: 'emp-guest',
      tenantId: 'tenant-1',
      tokenType: 'access',
      jti: 'jti-guest',
      guestTableId: 'table-42',
    });
    const request: any = { headers: { authorization: 'Bearer guest-token' } };
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(false);

    await guard.canActivate(mockContext(request));

    expect(request.guestTableId).toBe('table-42');
  });

  it('leaves request.guestTableId undefined for a staff token', async () => {
    tokenService.verifyAccessToken.mockReturnValue({
      employeeId: 'emp-staff',
      tenantId: 'tenant-1',
      tokenType: 'access',
      jti: 'jti-staff',
    });
    const request: any = { headers: { authorization: 'Bearer staff-token' } };
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(false);

    await guard.canActivate(mockContext(request));

    expect(request.guestTableId).toBeUndefined();
  });
});
