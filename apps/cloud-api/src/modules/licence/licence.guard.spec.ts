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
