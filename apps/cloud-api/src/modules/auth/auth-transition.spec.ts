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
import { PinAttemptLimiter } from './pin-attempt-limiter';
import { TurnstileService } from '../platform/turnstile.service';

const disabledTurnstile = {
  isEnabled: jest.fn().mockResolvedValue(false),
} as unknown as TurnstileService;

function testConfig(omitTokenFromLoginBodyEnabled?: boolean): ConfigService {
  return new ConfigService({
    appEnv: 'test',
    corsOrigins: ['https://app.example.test'],
    csrf: { secret: 'csrf-test-secret' },
    // These cases drive the legacy code+PIN login, which is off unless switched on.
    auth: { legacyPinLoginEnabled: true, omitTokenFromLoginBodyEnabled },
    proxyIdentity: {
      enforcementEnabled: false,
      posWeb: { identity: 'pos-secret', origin: 'https://app.example.test' },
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
      {} as any,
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
      new CsrfService(localConfig),
      { log: jest.fn() } as any,
      {} as any,
      new PinAttemptLimiter(),
      localConfig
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
        {} as any,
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
