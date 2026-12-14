import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionGuard } from './permission.guard';

function ctx(request: Record<string, unknown>): ExecutionContext {
  return {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('PermissionGuard tenant source', () => {
  const reflector = { getAllAndOverride: jest.fn().mockReturnValue('orders.read') };
  const canAccess = jest.fn();
  const guard = new PermissionGuard(reflector as unknown as Reflector, { canAccess } as any);

  beforeEach(() => canAccess.mockReset().mockResolvedValue(true));

  it('refuses a request without an authenticated tenant even if an x-tenant-id header is sent', async () => {
    const request = { employeeId: 'emp-1', headers: { 'x-tenant-id': 'tenant-b' } };
    await expect(guard.canActivate(ctx(request))).rejects.toBeInstanceOf(ForbiddenException);
    expect(canAccess).not.toHaveBeenCalled();
  });

  it('checks the permission against the authenticated tenant, not the header', async () => {
    const request = {
      tenantId: 'tenant-a',
      employeeId: 'emp-1',
      headers: { 'x-tenant-id': 'tenant-b' },
    };
    await expect(guard.canActivate(ctx(request))).resolves.toBe(true);
    expect(canAccess).toHaveBeenCalledWith('tenant-a', 'emp-1', 'orders.read');
  });
});
