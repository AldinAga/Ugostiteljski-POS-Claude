import { ExecutionContext, HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { LicenceGuard } from './licence.guard';

function ctx(request: any): ExecutionContext {
  return {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('LicenceGuard tenant source', () => {
  it('refuses a request with no verified tenant, ignoring a client-sent x-tenant-id header', async () => {
    const getForTenant = jest.fn();
    const guard = new LicenceGuard(new Reflector(), { getForTenant } as any);
    await expect(
      guard.canActivate(ctx({ headers: { 'x-tenant-id': 'someone-elses-tenant' } }))
    ).rejects.toBeInstanceOf(HttpException);
    expect(getForTenant).not.toHaveBeenCalled();
  });

  it('looks the licence up by request.tenantId', async () => {
    const getForTenant = jest
      .fn()
      .mockResolvedValue({ state: 'VALID', modules: new Set(), limits: {} });
    const guard = new LicenceGuard(new Reflector(), { getForTenant } as any);
    const request: any = { tenantId: 'verified', headers: { 'x-tenant-id': 'other' } };
    await expect(guard.canActivate(ctx(request))).resolves.toBe(true);
    expect(getForTenant).toHaveBeenCalledWith('verified');
    expect(request.licence.state).toBe('VALID');
  });
});

describe('LicenceGuard 402 body', () => {
  async function refusal(licence: any) {
    const guard = new LicenceGuard(new Reflector(), {
      getForTenant: jest.fn().mockResolvedValue(licence),
    } as any);
    const err: any = await guard.canActivate(ctx({ tenantId: 't1' })).catch((e) => e);
    return { status: err.getStatus(), body: err.getResponse() };
  }
  const locked = (reason?: string) => ({
    state: 'EXPIRED',
    modules: new Set(),
    limits: {},
    reason,
  });

  it('a genuine expiry is subscription_expired / expired', async () => {
    const r = await refusal(locked('expired'));
    expect(r.status).toBe(402);
    expect(r.body).toMatchObject({ code: 'subscription_expired', reason: 'expired' });
  });

  it.each(['suspended', 'revoked', 'cancelled'])(
    '%s is licence_blocked with that reason',
    async (reason) => {
      const r = await refusal(locked(reason));
      expect(r.status).toBe(402);
      expect(r.body).toMatchObject({ code: 'licence_blocked', reason });
    }
  );

  it('an EXPIRED licence with no reason fails closed as a block', async () => {
    expect((await refusal(locked(undefined))).body).toMatchObject({
      code: 'licence_blocked',
      reason: 'suspended',
    });
  });

  it('NONE stays no_entitlement with no reason', async () => {
    const r = await refusal({ state: 'NONE', modules: new Set(), limits: {} });
    expect(r.body).toMatchObject({ code: 'no_entitlement' });
    expect(r.body.reason).toBeUndefined();
  });
});
