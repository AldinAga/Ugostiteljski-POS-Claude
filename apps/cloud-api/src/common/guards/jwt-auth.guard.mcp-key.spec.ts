import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtAuthGuard } from './jwt-auth.guard';
import { AllowApiKey, RejectApiKey } from './jwt-auth.decorator';

const KEY = 'mk_' + 'A'.repeat(43);

class Routes {
  open() {}
  @AllowApiKey()
  marked() {}
  @RejectApiKey()
  keys() {}
}

function ctx(handler: () => void, req: any): ExecutionContext {
  return {
    getHandler: () => handler,
    getClass: () => Routes,
    switchToHttp: () => ({ getRequest: () => req }),
  } as any;
}

function make(principal: any, jwtVerify = jest.fn(() => null)) {
  const mcpKeys = { authenticate: jest.fn(async () => principal) };
  const metrics = { recordAuthFailure: jest.fn() };
  const cookies = { readTenant: jest.fn(() => 'cookie-jwt') };
  const guard = new JwtAuthGuard(
    new Reflector(),
    { verifyAccessToken: jwtVerify } as any,
    metrics as any,
    cookies as any,
    mcpKeys as any
  );
  return { guard, mcpKeys, jwtVerify };
}

const principal = { keyId: 'k1', tenantId: 'tenant-A', employeeId: 'emp-1', scope: 'write' };
const req = (over: any = {}) => ({
  method: 'GET',
  headers: { authorization: `Bearer ${KEY}` },
  ...over,
});

describe('JwtAuthGuard with an automation key', () => {
  it('takes tenant and employee from the key, ignoring a client-supplied tenant header', async () => {
    const { guard, jwtVerify } = make(principal);
    const r: any = req({ headers: { authorization: `Bearer ${KEY}`, 'x-tenant-id': 'tenant-B' } });
    await expect(guard.canActivate(ctx(Routes.prototype.open, r))).resolves.toBe(true);
    expect(r).toMatchObject({
      tenantId: 'tenant-A',
      employeeId: 'emp-1',
      authMethod: 'mcp',
      actorType: 'integration',
      auditMetadata: { via: 'mcp', keyId: 'k1' },
    });
    expect(jwtVerify).not.toHaveBeenCalled();
  });

  it('refuses an unknown, expired or revoked key with the same 401 as a bad token', async () => {
    const { guard } = make(null);
    await expect(guard.canActivate(ctx(Routes.prototype.open, req()))).rejects.toBeInstanceOf(
      UnauthorizedException
    );
  });

  it('refuses a key presented through a gateway terminal of another restaurant', async () => {
    const { guard } = make(principal);
    const r = req({ gatewayTerminal: { tenantId: 'tenant-B', terminalType: 'pos' } });
    await expect(guard.canActivate(ctx(Routes.prototype.open, r))).rejects.toBeInstanceOf(
      UnauthorizedException
    );
  });

  it('a read key cannot mutate, a write key can', async () => {
    const ro = make({ ...principal, scope: 'read' }).guard;
    await expect(
      ro.canActivate(ctx(Routes.prototype.open, req({ method: 'POST' })))
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(ro.canActivate(ctx(Routes.prototype.open, req()))).resolves.toBe(true);
    await expect(
      make(principal).guard.canActivate(ctx(Routes.prototype.marked, req({ method: 'PATCH' })))
    ).resolves.toBe(true);
  });

  it('a write key is refused on any mutating route nobody marked AllowApiKey', async () => {
    const { guard } = make(principal);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      await expect(
        guard.canActivate(ctx(Routes.prototype.open, req({ method })))
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
    // reads stay open without a marker
    await expect(guard.canActivate(ctx(Routes.prototype.open, req()))).resolves.toBe(true);
  });

  it('a key cannot call a route marked RejectApiKey (key management)', async () => {
    const { guard } = make(principal);
    await expect(guard.canActivate(ctx(Routes.prototype.keys, req()))).rejects.toBeInstanceOf(
      ForbiddenException
    );
  });

  it('fails closed when no key service is wired', async () => {
    const guard = new JwtAuthGuard(
      new Reflector(),
      { verifyAccessToken: jest.fn() } as any,
      { recordAuthFailure: jest.fn() } as any,
      { readTenant: jest.fn() } as any
    );
    await expect(guard.canActivate(ctx(Routes.prototype.open, req()))).rejects.toBeInstanceOf(
      UnauthorizedException
    );
  });

  it('a cookie never becomes a key (CSRF stays tied to cookie sessions)', async () => {
    // The session cookie itself holds an mk_ string and no Authorization header is sent.
    const mcpKeys = { authenticate: jest.fn(async () => principal) };
    const guard = new JwtAuthGuard(
      new Reflector(),
      { verifyAccessToken: jest.fn(() => null) } as any,
      { recordAuthFailure: jest.fn() } as any,
      { readTenant: jest.fn(() => KEY) } as any,
      mcpKeys as any
    );
    const r: any = { method: 'POST', headers: {} };
    await expect(guard.canActivate(ctx(Routes.prototype.open, r))).rejects.toBeInstanceOf(
      UnauthorizedException
    );
    expect(mcpKeys.authenticate).not.toHaveBeenCalled();
  });
});
