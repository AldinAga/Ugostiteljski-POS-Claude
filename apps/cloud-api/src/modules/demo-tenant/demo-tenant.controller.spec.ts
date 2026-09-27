import { ConflictException, ParseUUIDPipe } from '@nestjs/common';
import { GUARDS_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { DemoTenantController } from './demo-tenant.controller';
import { DemoTenantService } from './demo-tenant.service';

const ID = '00000000-0000-4000-8000-000000000001';
const request = { centralAdminId: 'ca-7' };

function build(overrides: Partial<Record<'create' | 'reset' | 'remove', jest.Mock>> = {}) {
  const service = {
    create: jest.fn().mockResolvedValue({ tenantId: 't-new', name: 'Demo' }),
    reset: jest.fn().mockResolvedValue({ tenantId: ID, name: 'Demo' }),
    remove: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as DemoTenantService;
  const audit = { log: jest.fn() };
  return { service, audit, controller: new DemoTenantController(service, audit as any) };
}

describe('DemoTenantController', () => {
  it('is guarded by CentralAuthGuard at class level', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, DemoTenantController) ?? [];
    expect(guards).toContain(CentralAuthGuard);
  });

  it('delegates reset and delete with the path id', async () => {
    const { service, controller } = build();
    await controller.reset(ID, request);
    await controller.remove(ID, request);
    expect(service.reset).toHaveBeenCalledWith(ID);
    expect(service.remove).toHaveBeenCalledWith(ID);
  });

  it.each(['reset', 'remove'])('validates :id of %s with ParseUUIDPipe', (handler) => {
    const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, DemoTenantController, handler) as Record<
      string,
      { data?: string; pipes: unknown[] }
    >;
    const idArg = Object.values(args).find((a) => a.data === 'id');
    expect(idArg?.pipes.some((p) => p instanceof ParseUUIDPipe)).toBe(true);
  });

  it('audits create, reset and delete with the central admin as actor', async () => {
    const { audit, controller } = build();
    await controller.create({ name: 'Demo' }, request);
    await controller.reset(ID, request);
    await controller.remove(ID, request);
    const actor = { actorType: 'user', actorId: 'ca-7', metadata: { principal: 'central_admin' } };
    expect(audit.log).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ ...actor, tenantId: 't-new', action: 'demo_tenant.created' })
    );
    expect(audit.log).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ ...actor, tenantId: ID, action: 'demo_tenant.reset' })
    );
    // The tenant row is gone after delete, so the entry cannot reference it by FK.
    expect(audit.log).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        ...actor,
        action: 'demo_tenant.deleted',
        resourceType: 'tenant',
        resourceId: ID,
      })
    );
    expect(audit.log.mock.calls[2][0].tenantId).toBeUndefined();
  });

  it('does not audit a refused reset', async () => {
    const { audit, controller } = build({
      reset: jest.fn().mockRejectedValue(new ConflictException('x')),
    });
    await expect(controller.reset(ID, request)).rejects.toThrow(ConflictException);
    expect(audit.log).not.toHaveBeenCalled();
  });
});
