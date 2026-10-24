import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { LoginDiscoveryService } from './login-discovery.service';

/**
 * POST /auth/login without a tenantId: the restaurant is found from the credentials.
 *
 * Why it exists: admin-web used to send a build-time default tenant id, so every restaurant the
 * parent provisions could activate (activation signs in directly) and then never log in again.
 * The real LoginDiscoveryService runs here over a fake candidate query (its SQL has its own
 * Postgres-tier spec); the hasher is fake so a stored hash "ok:<n>" verifies exactly the
 * password "pw-<n>".
 */

type Candidate = { tenantId: string; tenantName: string; passwordHash: string };

function build(candidates: Candidate[]) {
  const rowsChain: any = {
    from: () => rowsChain,
    innerJoin: () => rowsChain,
    where: () => rowsChain,
    orderBy: () => rowsChain,
    limit: async () => candidates,
  };
  const verify = jest.fn(async (plain: string, stored: string) => stored === `ok:${plain}`);
  const hasher: any = { verify, hash: jest.fn(async () => 'dummy') };
  const discovery = new LoginDiscoveryService({ select: () => rowsChain } as any, hasher);

  const employees = new Map<string, any>();
  const employeeService = {
    verifyPassword: jest.fn(async (tenantId: string, _email: string, password: string) => {
      const c = candidates.find((x) => x.tenantId === tenantId);
      return c && c.passwordHash === `ok:${password}`
        ? (employees.get(tenantId) ?? {
            id: `emp-${tenantId}`,
            tenantId,
            email: 'a@b.rs',
            firstName: 'A',
            lastName: null,
          })
        : null;
    }),
  };
  const tokens = {
    issueAccessToken: jest.fn((id: string, tenantId: string) => ({
      token: `jwt-${id}-${tenantId}`,
      expiresIn: 900,
    })),
  };
  const controller = new AuthController(
    employeeService as any,
    tokens as any,
    {} as any,
    { isCookieCapable: () => false } as any,
    {} as any,
    {} as any,
    { isEnabled: async () => false } as any,
    {} as any,
    discovery
  );
  return { controller, employeeService, tokens, verify, hasher };
}

const cand = (id: string, name: string, pw: string): Candidate => ({
  tenantId: id,
  tenantName: name,
  passwordHash: `ok:${pw}`,
});

describe('AuthController.login without a tenantId', () => {
  it('logs in to the single tenant whose password verifies, exactly as with an explicit id', async () => {
    const { controller, employeeService, tokens } = build([cand('t-1', 'Kafana', 'pw-1')]);
    const res: any = await controller.login({ email: 'A@B.rs', password: 'pw-1' } as any);
    expect(employeeService.verifyPassword).toHaveBeenCalledWith('t-1', 'A@B.rs', 'pw-1');
    expect(tokens.issueAccessToken).toHaveBeenCalledWith('emp-t-1', 't-1');
    expect(res.accessToken).toBe('jwt-emp-t-1-t-1');
  });

  it('answers 409 tenant_choice_required with both restaurants when the same password opens two', async () => {
    const { controller, tokens } = build([
      cand('t-b', 'Bistro', 'pw-1'),
      cand('t-a', 'Aleksa', 'pw-1'),
    ]);
    const err: any = await controller
      .login({ email: 'a@b.rs', password: 'pw-1' } as any)
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({
      code: 'tenant_choice_required',
      tenants: [
        { id: 't-a', name: 'Aleksa' },
        { id: 't-b', name: 'Bistro' },
      ],
    });
    expect(String(err.getResponse().message)).toMatch(/restoran/i);
    expect(tokens.issueAccessToken).not.toHaveBeenCalled();
  });

  it('lists only restaurants whose password verified: another tenant with a different password is neither listed nor entered', async () => {
    const { controller, tokens } = build([
      cand('t-1', 'Prvi', 'pw-1'),
      cand('t-2', 'Drugi', 'something-else'),
    ]);
    const res: any = await controller.login({ email: 'a@b.rs', password: 'pw-1' } as any);
    expect(tokens.issueAccessToken).toHaveBeenCalledWith('emp-t-1', 't-1');
    expect(res.employee.id).toBe('emp-t-1');
  });

  it('does not reveal restaurants to someone who knows the e-mail but not the password', async () => {
    const { controller } = build([cand('t-1', 'Prvi', 'pw-1'), cand('t-2', 'Drugi', 'pw-1')]);
    const err: any = await controller
      .login({ email: 'a@b.rs', password: 'wrong' } as any)
      .catch((e) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect(JSON.stringify(err.getResponse())).not.toMatch(/Prvi|Drugi|t-1|t-2/);
  });

  it('answers the same 401 for an unknown e-mail, and still runs the argon2 work', async () => {
    const { controller, verify, hasher } = build([]);
    const err: any = await controller
      .login({ email: 'nobody@b.rs', password: 'pw' } as any)
      .catch((e) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect(err.message).toBe('Invalid email or password');
    // Timing: no candidate means every verify is against the dummy hash.
    expect(hasher.hash).toHaveBeenCalled();
    expect(verify).toHaveBeenCalled();
  });

  it('answers 401 when the single discovered account then fails the tenant-scoped check', async () => {
    const { controller, employeeService } = build([cand('t-1', 'Prvi', 'pw-1')]);
    employeeService.verifyPassword.mockResolvedValueOnce(null as any); // e.g. deactivated in between
    await expect(
      controller.login({ email: 'a@b.rs', password: 'pw-1' } as any)
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('with an explicit tenantId behaves exactly as before: no discovery, tenant-scoped verify only', async () => {
    const { controller, employeeService, verify } = build([
      cand('t-1', 'Prvi', 'pw-1'),
      cand('t-2', 'Drugi', 'pw-1'),
    ]);
    await controller.login({ tenantId: 't-2', email: 'a@b.rs', password: 'pw-1' } as any);
    expect(employeeService.verifyPassword).toHaveBeenCalledTimes(1);
    expect(employeeService.verifyPassword).toHaveBeenCalledWith('t-2', 'a@b.rs', 'pw-1');
    // Discovery's argon2 work never ran (the fake EmployeeService does not hash).
    expect(verify).not.toHaveBeenCalled();
  });
});
