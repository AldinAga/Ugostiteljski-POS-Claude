import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { EmployeeService } from './employee.service';
import { AuthTokenService } from './auth-token.service';
import { RbacService } from './rbac.service';
import { CsrfService, ProxyIdentityService, SessionCookieService } from '../../common/auth';
import { TurnstileService } from '../platform/turnstile.service';
import { EmployeeAssertionService } from './employee-assertion.service';
import { LoginDiscoveryService } from './login-discovery.service';

const disabledTurnstile = {
  isEnabled: jest.fn().mockResolvedValue(false),
} as unknown as TurnstileService;

describe('AuthController.login', () => {
  it('returns an access token for valid credentials', async () => {
    const employee = {
      id: 'emp-1',
      tenantId: 't-1',
      email: 'a@b.com',
      firstName: 'A',
      lastName: 'B',
    };
    const employeeService = {
      verifyPassword: jest.fn().mockResolvedValue(employee),
    } as unknown as EmployeeService;
    const tokenService = {
      issueAccessToken: jest.fn().mockReturnValue({ token: 'jwt-token', expiresIn: 900 }),
    } as unknown as AuthTokenService;
    const rbacService = {} as unknown as RbacService;
    const controller = new AuthController(
      employeeService,
      tokenService,
      rbacService,
      {} as ProxyIdentityService,
      {} as SessionCookieService,
      {} as CsrfService,
      disabledTurnstile,
      {} as EmployeeAssertionService,
      {} as LoginDiscoveryService
    );

    const result = await controller.login({
      tenantId: 't-1',
      email: 'a@b.com',
      password: 'secret',
    });

    expect(employeeService.verifyPassword).toHaveBeenCalledWith('t-1', 'a@b.com', 'secret');
    expect(tokenService.issueAccessToken).toHaveBeenCalledWith('emp-1', 't-1');
    expect(result).toEqual({
      accessToken: 'jwt-token',
      expiresIn: 900,
      employee: { id: 'emp-1', firstName: 'A', lastName: 'B', email: 'a@b.com' },
    });
  });

  it('throws 401 for invalid credentials', async () => {
    const employeeService = {
      verifyPassword: jest.fn().mockResolvedValue(null),
    } as unknown as EmployeeService;
    const tokenService = { issueAccessToken: jest.fn() } as unknown as AuthTokenService;
    const rbacService = {} as unknown as RbacService;
    const controller = new AuthController(
      employeeService,
      tokenService,
      rbacService,
      {} as ProxyIdentityService,
      {} as SessionCookieService,
      {} as CsrfService,
      disabledTurnstile,
      {} as EmployeeAssertionService,
      {} as LoginDiscoveryService
    );

    await expect(
      controller.login({ tenantId: 't-1', email: 'a@b.com', password: 'wrong' })
    ).rejects.toThrow(UnauthorizedException);
  });
});

describe('AuthController.me', () => {
  function controllerWith(isDemo: boolean) {
    const employeeService = {
      findById: jest.fn().mockResolvedValue({
        id: 'e1',
        tenantId: 't1',
        firstName: 'A',
        lastName: 'B',
        email: 'a@b',
      }),
      isDemoTenant: jest.fn().mockResolvedValue(isDemo),
    } as unknown as EmployeeService;
    const rbac = {
      getEffectivePermissions: jest.fn().mockResolvedValue([]),
    } as unknown as RbacService;
    const csrf = { issue: jest.fn().mockReturnValue('csrf') } as unknown as CsrfService;
    const controller = new AuthController(
      employeeService,
      {} as AuthTokenService,
      rbac,
      {} as ProxyIdentityService,
      {} as SessionCookieService,
      csrf,
      disabledTurnstile,
      {} as EmployeeAssertionService,
      {} as LoginDiscoveryService
    );
    return { controller, employeeService };
  }

  it('reports tenant.isDemo = true for a demo tenant, looked up by the authenticated tenant', async () => {
    const { controller, employeeService } = controllerWith(true);
    const res = await controller.me({ employeeId: 'e1', tenantId: 't1', jti: 'j' });
    expect(res.tenant).toEqual({ isDemo: true });
    expect(employeeService.isDemoTenant).toHaveBeenCalledWith('t1');
  });

  it('reports tenant.isDemo = false for a real tenant', async () => {
    const { controller } = controllerWith(false);
    const res = await controller.me({ employeeId: 'e1', tenantId: 't1', jti: 'j' });
    expect(res.tenant).toEqual({ isDemo: false });
  });
});

describe('AuthController.issueGatewayAssertion', () => {
  function controllerWith(issue: jest.Mock) {
    return new AuthController(
      {} as EmployeeService,
      {} as AuthTokenService,
      {} as RbacService,
      {} as ProxyIdentityService,
      {} as SessionCookieService,
      {} as CsrfService,
      disabledTurnstile,
      { issue } as unknown as EmployeeAssertionService,
      {} as LoginDiscoveryService
    );
  }

  it('issues for the AUTHENTICATED employee and tenant, from the session', async () => {
    const issue = jest.fn().mockResolvedValue({ assertion: 'a', expiresAt: 'x' });
    const res = await controllerWith(issue).issueGatewayAssertion({
      employeeId: 'e1',
      tenantId: 't1',
    });
    expect(issue).toHaveBeenCalledWith('t1', 'e1', { lapsed: false });
    expect(res).toEqual({ assertion: 'a', expiresAt: 'x' });
  });

  it.each([
    ['EXPIRED', true],
    ['VALID', false],
    ['GRACE', false],
  ])('with the licence %s the statement is cut down (lapsed=%s)', async (state, lapsed) => {
    const issue = jest.fn().mockResolvedValue({ assertion: 'a', expiresAt: 'x' });
    await controllerWith(issue).issueGatewayAssertion({
      employeeId: 'e1',
      tenantId: 't1',
      licence: { state },
    });
    expect(issue).toHaveBeenCalledWith('t1', 'e1', { lapsed });
  });

  it('refuses a QR-guest session, so a guest token cannot become a staff statement', async () => {
    const issue = jest.fn();
    await expect(
      controllerWith(issue).issueGatewayAssertion({
        employeeId: 'guest-emp',
        tenantId: 't1',
        guestTableId: 'table-1',
      })
    ).rejects.toThrow(ForbiddenException);
    expect(issue).not.toHaveBeenCalled();
  });
});
