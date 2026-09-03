import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import {
  COOKIE_CAPABLE_HEADER,
  CSRF_HEADER,
  PROXY_IDENTITY_HEADER,
  CsrfService,
  ProxyIdentityService,
  SessionCookieService,
} from '../../common/auth';
import { AuthController } from './auth.controller';
import { CentralAuthController } from '../central-auth/central-auth.controller';

const config = new ConfigService({
  appEnv: 'test',
  corsOrigins: ['https://app.example.test'],
  csrf: { secret: 'csrf-test-secret' },
  proxyIdentity: {
    enforcementEnabled: false,
    posWeb: 'pos-secret',
    centralAdminWeb: 'central-secret',
  },
});

function responseMock(): jest.Mocked<Pick<Response, 'cookie' | 'clearCookie'>> {
  return {
    cookie: jest.fn(),
    clearCookie: jest.fn(),
  } as any;
}

function requestFor(path: string, identity?: string, capable = false): Request {
  return {
    originalUrl: path,
    url: path,
    headers: {
      origin: 'https://app.example.test',
      ...(identity ? { [PROXY_IDENTITY_HEADER]: identity } : {}),
      ...(capable ? { [COOKIE_CAPABLE_HEADER]: '1' } : {}),
    },
  } as Request;
}

describe('two-signal cookie issuance and token-body gating', () => {
  const proxyIdentity = new ProxyIdentityService(config);
  const cookies = new SessionCookieService(config);
  const csrf = new CsrfService(config);

  function tenantController() {
    const employee = {
      id: 'emp-1',
      tenantId: 'tenant-1',
      email: 'employee@example.test',
      firstName: 'Test',
      lastName: 'Employee',
    };
    const employeeService = { verifyPassword: jest.fn().mockResolvedValue(employee) };
    const tokenService = {
      issueAccessToken: jest.fn().mockReturnValue({ token: 'tenant-token', expiresIn: 900 }),
      verifyAccessToken: jest.fn().mockReturnValue({
        employeeId: employee.id,
        tenantId: employee.tenantId,
        tokenType: 'access',
        jti: 'tenant-jti',
      }),
    };
    return new AuthController(
      employeeService as any,
      tokenService as any,
      {} as any,
      proxyIdentity,
      cookies,
      csrf
    );
  }

  it.each([
    { name: 'both signals', identity: 'pos-secret', capable: true, omitted: true, cookie: true },
    {
      name: 'identity only',
      identity: 'pos-secret',
      capable: false,
      omitted: false,
      cookie: false,
    },
    { name: 'marker only', identity: undefined, capable: true, omitted: false, cookie: false },
    { name: 'no signals', identity: undefined, capable: false, omitted: false, cookie: false },
  ])('tenant login: $name', async ({ identity, capable, omitted, cookie }) => {
    const response = responseMock();
    const result = await tenantController().login(
      { tenantId: 'tenant-1', email: 'employee@example.test', password: 'pw' },
      requestFor('/api/v1/auth/login', identity, capable),
      response as any
    );

    expect('accessToken' in result).toBe(!omitted);
    expect('csrfToken' in result).toBe(omitted);
    expect(response.cookie).toHaveBeenCalledTimes(cookie ? 1 : 0);
  });

  it('central login applies the same gate to its real `token` field name', async () => {
    const centralService = {
      login: jest.fn().mockResolvedValue({ token: 'central-token', expiresIn: 3600 }),
      verifyToken: jest.fn().mockReturnValue({
        centralAdminId: 'admin-1',
        scope: 'central_admin',
        tokenType: 'access',
        jti: 'central-jti',
      }),
    };
    const controller = new CentralAuthController(
      centralService as any,
      proxyIdentity,
      cookies,
      csrf
    );

    const browserResponse = responseMock();
    const browserResult = await controller.login(
      { email: 'admin@example.test', password: 'pw' },
      requestFor('/api/v1/central/auth/login', 'central-secret', true),
      browserResponse as any
    );
    expect(browserResult).not.toHaveProperty('token');
    expect(browserResult).not.toHaveProperty('accessToken');
    expect(browserResult).toHaveProperty('csrfToken');
    expect(browserResponse.cookie).toHaveBeenCalledTimes(1);

    const legacyResponse = responseMock();
    const legacyResult = await controller.login(
      { email: 'admin@example.test', password: 'pw' },
      requestFor('/api/v1/central/auth/login', 'central-secret', false),
      legacyResponse as any
    );
    expect(legacyResult).toHaveProperty('token', 'central-token');
    expect(legacyResponse.cookie).not.toHaveBeenCalled();
  });

  it('central /me returns only the real role model plus jti-bound CSRF', async () => {
    const centralService = {
      getCurrentUser: jest.fn().mockResolvedValue({
        id: 'admin-1',
        email: 'admin@example.test',
        displayName: 'Admin',
        role: 'support',
      }),
    };
    const controller = new CentralAuthController(
      centralService as any,
      proxyIdentity,
      cookies,
      csrf
    );
    const result = await controller.me({ centralAdminId: 'admin-1', jti: 'central-jti' });
    expect(result).toEqual({
      id: 'admin-1',
      email: 'admin@example.test',
      displayName: 'Admin',
      role: 'support',
      csrfToken: csrf.issue('central-jti'),
    });
    expect(result).not.toHaveProperty('permissions');
  });
});

describe('logout CSRF and cookie clearing semantics', () => {
  const proxyIdentity = new ProxyIdentityService(config);
  const realCookies = new SessionCookieService(config);
  const csrf = new CsrfService(config);

  function controller(readToken: string | null, decoded: object | null) {
    const cookieService = {
      readTenant: jest.fn().mockReturnValue(readToken),
      clearTenant: jest.fn(),
    };
    const tokenService = { verifyAccessToken: jest.fn().mockReturnValue(decoded) };
    return {
      cookieService,
      instance: new AuthController(
        {} as any,
        tokenService as any,
        {} as any,
        proxyIdentity,
        cookieService as any,
        csrf
      ),
    };
  }

  it('clears an authenticated cookie and returns only after valid CSRF', async () => {
    const { instance, cookieService } = controller('valid-token', {
      employeeId: 'emp-1',
      tenantId: 'tenant-1',
      tokenType: 'access',
      jti: 'session-jti',
    });
    const request = requestFor('/api/v1/auth/logout');
    request.headers[CSRF_HEADER] = csrf.issue('session-jti');
    await expect(instance.logout(request, responseMock() as any)).resolves.toBeUndefined();
    expect(cookieService.clearTenant).toHaveBeenCalledTimes(1);
  });

  it('returns 403 and does not clear a valid session when CSRF is invalid', async () => {
    const { instance, cookieService } = controller('valid-token', {
      employeeId: 'emp-1',
      tenantId: 'tenant-1',
      tokenType: 'access',
      jti: 'session-jti',
    });
    const request = requestFor('/api/v1/auth/logout');
    request.headers[CSRF_HEADER] = csrf.issue('different-jti');
    await expect(instance.logout(request, responseMock() as any)).rejects.toBeInstanceOf(
      ForbiddenException
    );
    expect(cookieService.clearTenant).not.toHaveBeenCalled();
  });

  it.each([
    ['absent cookie', null, null],
    ['expired/invalid cookie', 'expired-token', null],
  ])('clears and succeeds for %s', async (_name, token, decoded) => {
    const { instance, cookieService } = controller(token, decoded);
    await expect(
      instance.logout(requestFor('/api/v1/auth/logout'), responseMock() as any)
    ).resolves.toBeUndefined();
    expect(cookieService.clearTenant).toHaveBeenCalledTimes(1);
  });

  it('central logout uses the central cookie and the same CSRF rules', async () => {
    const centralService = {
      verifyToken: jest.fn().mockReturnValue({
        centralAdminId: 'admin-1',
        scope: 'central_admin',
        tokenType: 'access',
        jti: 'central-jti',
      }),
    };
    const cookieService = {
      readCentral: jest.fn().mockReturnValue('central-token'),
      clearCentral: jest.fn(),
    };
    const instance = new CentralAuthController(
      centralService as any,
      proxyIdentity,
      cookieService as any,
      csrf
    );
    const request = requestFor('/api/v1/central/auth/logout');
    request.headers[CSRF_HEADER] = csrf.issue('central-jti');
    await expect(instance.logout(request, responseMock() as any)).resolves.toBeUndefined();
    expect(cookieService.clearCentral).toHaveBeenCalledTimes(1);
  });

  it('uses host-only, httpOnly, Path=/ cookies with matching clear options', () => {
    const response = responseMock();
    realCookies.setTenant(response as any, 'token', 900);
    realCookies.clearTenant(response as any);
    expect(response.cookie).toHaveBeenCalledWith(
      'tenant_access_token',
      'token',
      expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/' })
    );
    expect((response.cookie as jest.Mock).mock.calls[0][2]).not.toHaveProperty('domain');
    expect(response.clearCookie).toHaveBeenCalledWith(
      'tenant_access_token',
      expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/' })
    );
  });
});
