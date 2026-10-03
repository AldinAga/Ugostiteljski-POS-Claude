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
import { EmployeeController } from './employee.controller';
import { CentralAuthController } from '../central-auth/central-auth.controller';
import { TurnstileService } from '../platform/turnstile.service';

const disabledTurnstile = {
  isEnabled: jest.fn().mockResolvedValue(false),
} as unknown as TurnstileService;

function testConfig(omitTokenFromLoginBodyEnabled?: boolean): ConfigService {
  return new ConfigService({
    appEnv: 'test',
    corsOrigins: ['https://app.example.test'],
    csrf: { secret: 'csrf-test-secret' },
    ...(omitTokenFromLoginBodyEnabled === undefined
      ? {}
      : { auth: { omitTokenFromLoginBodyEnabled } }),
    proxyIdentity: {
      enforcementEnabled: false,
      posWeb: { identity: 'pos-secret', origin: 'https://app.example.test' },
      centralAdminWeb: { identity: 'central-secret', origin: 'https://app.example.test' },
    },
  });
}

const config = testConfig();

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

describe('independent cookie-issuance and body-token gates', () => {
  function tenantController(omitTokenFromLoginBodyEnabled?: boolean) {
    const localConfig = testConfig(omitTokenFromLoginBodyEnabled);
    const proxyIdentity = new ProxyIdentityService(localConfig);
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
      new SessionCookieService(localConfig),
      new CsrfService(localConfig),
      disabledTurnstile,
      {} as any
    );
  }

  it.each([
    {
      name: 'flag off by default with both signals',
      omitEnabled: undefined,
      identity: 'pos-secret',
      capable: true,
      token: true,
      cookie: true,
    },
    {
      name: 'flag off by default with neither signal',
      omitEnabled: undefined,
      identity: undefined,
      capable: false,
      token: true,
      cookie: false,
    },
    {
      name: 'flag on with both signals',
      omitEnabled: true,
      identity: 'pos-secret',
      capable: true,
      token: false,
      cookie: true,
    },
    {
      name: 'flag on with identity only',
      omitEnabled: true,
      identity: 'pos-secret',
      capable: false,
      token: true,
      cookie: false,
    },
    {
      name: 'flag on with marker only',
      omitEnabled: true,
      identity: undefined,
      capable: true,
      token: true,
      cookie: false,
    },
    {
      name: 'flag on with neither signal',
      omitEnabled: true,
      identity: undefined,
      capable: false,
      token: true,
      cookie: false,
    },
  ])('tenant login: $name', async ({ omitEnabled, identity, capable, token, cookie }) => {
    const response = responseMock();
    const result = await tenantController(omitEnabled).login(
      { tenantId: 'tenant-1', email: 'employee@example.test', password: 'pw' },
      requestFor('/api/v1/auth/login', identity, capable),
      response as any
    );

    expect('accessToken' in result).toBe(token);
    expect('csrfToken' in result).toBe(cookie);
    expect(response.cookie).toHaveBeenCalledTimes(cookie ? 1 : 0);
  });

  it.each([
    {
      name: 'flag off by default with both signals',
      omitEnabled: undefined,
      capable: true,
      token: true,
      cookie: true,
    },
    {
      name: 'flag off by default with a missing marker',
      omitEnabled: undefined,
      capable: false,
      token: true,
      cookie: false,
    },
    {
      name: 'flag on with both signals',
      omitEnabled: true,
      capable: true,
      token: false,
      cookie: true,
    },
    {
      name: 'flag on with a missing marker',
      omitEnabled: true,
      capable: false,
      token: true,
      cookie: false,
    },
  ])('tenant PIN verify: $name', async ({ omitEnabled, capable, token, cookie }) => {
    const localConfig = testConfig(omitEnabled);
    const employeeService = {
      verifyPin: jest.fn().mockResolvedValue({ id: 'emp-1', tenantId: 'tenant-1' }),
    };
    const tokenService = {
      issueAccessToken: jest.fn().mockReturnValue({ token: 'tenant-token', expiresIn: 900 }),
      verifyAccessToken: jest.fn().mockReturnValue({ jti: 'tenant-jti' }),
    };
    const controller = new EmployeeController(
      employeeService as any,
      tokenService as any,
      new ProxyIdentityService(localConfig),
      new SessionCookieService(localConfig),
      new CsrfService(localConfig)
    );
    const response = responseMock();
    const result = await controller.verifyPin(
      { tenantId: 'tenant-1', employeeCode: '001', pin: '1234' },
      requestFor('/api/v1/employees/verify-pin', 'pos-secret', capable),
      response as any
    );

    expect('accessToken' in result).toBe(token);
    expect('csrfToken' in result).toBe(cookie);
    expect(response.cookie).toHaveBeenCalledTimes(cookie ? 1 : 0);
  });

  function centralController(omitTokenFromLoginBodyEnabled?: boolean) {
    const localConfig = testConfig(omitTokenFromLoginBodyEnabled);
    const centralService = {
      login: jest.fn().mockResolvedValue({ token: 'central-token', expiresIn: 3600 }),
      verifyMfaLogin: jest.fn().mockResolvedValue({ token: 'central-token', expiresIn: 3600 }),
      verifyToken: jest.fn().mockReturnValue({
        centralAdminId: 'admin-1',
        scope: 'central_admin',
        tokenType: 'access',
        jti: 'central-jti',
      }),
    };
    return new CentralAuthController(
      centralService as any,
      new ProxyIdentityService(localConfig),
      new SessionCookieService(localConfig),
      new CsrfService(localConfig),
      disabledTurnstile
    );
  }

  it.each([
    {
      flow: 'login',
      name: 'flag off by default with both signals',
      omitEnabled: undefined,
      capable: true,
      token: true,
      cookie: true,
    },
    {
      flow: 'login',
      name: 'flag off by default with a missing marker',
      omitEnabled: undefined,
      capable: false,
      token: true,
      cookie: false,
    },
    {
      flow: 'login',
      name: 'flag on with both signals',
      omitEnabled: true,
      capable: true,
      token: false,
      cookie: true,
    },
    {
      flow: 'login',
      name: 'flag on with a missing marker',
      omitEnabled: true,
      capable: false,
      token: true,
      cookie: false,
    },
    {
      flow: 'MFA verify',
      name: 'flag off by default with both signals',
      omitEnabled: undefined,
      capable: true,
      token: true,
      cookie: true,
    },
    {
      flow: 'MFA verify',
      name: 'flag off by default with a missing marker',
      omitEnabled: undefined,
      capable: false,
      token: true,
      cookie: false,
    },
    {
      flow: 'MFA verify',
      name: 'flag on with both signals',
      omitEnabled: true,
      capable: true,
      token: false,
      cookie: true,
    },
    {
      flow: 'MFA verify',
      name: 'flag on with a missing marker',
      omitEnabled: true,
      capable: false,
      token: true,
      cookie: false,
    },
  ])('central $flow: $name', async ({ flow, omitEnabled, capable, token, cookie }) => {
    const controller = centralController(omitEnabled);
    const response = responseMock();
    const request = requestFor(
      flow === 'login' ? '/api/v1/central/auth/login' : '/api/v1/central/auth/mfa/verify',
      'central-secret',
      capable
    );
    const result =
      flow === 'login'
        ? await controller.login(
            { email: 'admin@example.test', password: 'pw' },
            request,
            response as any
          )
        : await controller.verifyMfa(
            { pendingToken: 'pending-token', code: '123456' },
            request,
            response as any
          );

    expect('token' in result).toBe(token);
    expect(result).not.toHaveProperty('accessToken');
    expect('csrfToken' in result).toBe(cookie);
    expect(response.cookie).toHaveBeenCalledTimes(cookie ? 1 : 0);
  });

  it('central /me returns only the real role model plus jti-bound CSRF', async () => {
    const proxyIdentity = new ProxyIdentityService(config);
    const cookies = new SessionCookieService(config);
    const csrf = new CsrfService(config);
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
      csrf,
      disabledTurnstile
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
        csrf,
        disabledTurnstile,
        {} as any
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
    const request = requestFor('/api/v1/auth/logout', 'pos-secret');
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
    const request = requestFor('/api/v1/auth/logout', 'pos-secret');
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
      instance.logout(requestFor('/api/v1/auth/logout', 'pos-secret'), responseMock() as any)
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
      csrf,
      disabledTurnstile
    );
    const request = requestFor('/api/v1/central/auth/logout', 'central-secret');
    request.headers[CSRF_HEADER] = csrf.issue('central-jti');
    await expect(instance.logout(request, responseMock() as any)).resolves.toBeUndefined();
    expect(cookieService.clearCentral).toHaveBeenCalledTimes(1);
  });

  it('uses host-only, httpOnly, Path=/ cookies with matching clear options', () => {
    const response = responseMock();
    const request = requestFor('/api/v1/auth/login', 'pos-secret');
    realCookies.setTenant(request, response as any, 'token', 900);
    realCookies.clearTenant(request, response as any);
    expect(response.cookie).toHaveBeenCalledWith(
      'pos_access_token',
      'token',
      expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/' })
    );
    expect((response.cookie as jest.Mock).mock.calls[0][2]).not.toHaveProperty('domain');
    expect(response.clearCookie).toHaveBeenCalledWith(
      'pos_access_token',
      expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/' })
    );
  });

  it.each([
    { appEnv: 'development', secure: false },
    { appEnv: 'test', secure: false },
    { appEnv: 'staging', secure: true },
    { appEnv: 'production', secure: true },
  ])('sets Secure=$secure in $appEnv', ({ appEnv, secure }) => {
    const cookieService = new SessionCookieService(new ConfigService({ appEnv }));
    const response = responseMock();

    const request = { headers: {} } as Request;
    cookieService.setTenant(request, response as any, 'token', 900);
    cookieService.clearTenant(request, response as any);

    expect((response.cookie as jest.Mock).mock.calls[0][2]).toEqual(
      expect.objectContaining({ secure })
    );
    expect((response.clearCookie as jest.Mock).mock.calls[0][1]).toEqual(
      expect.objectContaining({ secure })
    );
  });
});
