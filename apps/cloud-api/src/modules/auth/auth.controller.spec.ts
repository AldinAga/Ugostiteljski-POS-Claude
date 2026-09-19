import { UnauthorizedException } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { EmployeeService } from './employee.service';
import { AuthTokenService } from './auth-token.service';
import { RbacService } from './rbac.service';
import { CsrfService, ProxyIdentityService, SessionCookieService } from '../../common/auth';
import { TurnstileService } from '../platform/turnstile.service';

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
      disabledTurnstile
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
      disabledTurnstile
    );

    await expect(
      controller.login({ tenantId: 't-1', email: 'a@b.com', password: 'wrong' })
    ).rejects.toThrow(UnauthorizedException);
  });
});
