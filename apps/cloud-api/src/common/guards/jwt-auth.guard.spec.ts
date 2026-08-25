import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtAuthGuard } from './jwt-auth.guard';
import { AuthTokenService } from '../../modules/auth/auth-token.service';
import { MetricsService } from '../../modules/metrics/metrics.service';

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

  beforeEach(() => {
    tokenService = { verifyAccessToken: jest.fn() } as any;
    reflector = new Reflector();
    metricsService = { recordAuthFailure: jest.fn() } as any;
    guard = new JwtAuthGuard(reflector, tokenService, metricsService);
  });

  it('allows a request with a valid token and matching tenantId', async () => {
    tokenService.verifyAccessToken.mockReturnValue({ employeeId: 'emp-1', tenantId: 'tenant-1' });
    const request: any = { headers: { authorization: 'Bearer valid-token' }, tenantId: 'tenant-1' };
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(false);

    const result = await guard.canActivate(mockContext(request));

    expect(result).toBe(true);
    expect(request.employeeId).toBe('emp-1');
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

  it('rejects when token tenantId does not match request tenantId', async () => {
    tokenService.verifyAccessToken.mockReturnValue({ employeeId: 'emp-1', tenantId: 'tenant-A' });
    const request: any = { headers: { authorization: 'Bearer valid-token' }, tenantId: 'tenant-B' };
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(false);
    await expect(guard.canActivate(mockContext(request))).rejects.toThrow(UnauthorizedException);
  });

  it('allows a @SkipAuth() route through without a token', async () => {
    const request: any = { headers: {} };
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(true);
    const result = await guard.canActivate(mockContext(request));
    expect(result).toBe(true);
  });
});
