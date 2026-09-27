import { NotFoundException, ParseUUIDPipe } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { CentralEntitlementController } from './central-entitlement.controller';
import { CentralTenantController } from './central-tenant.controller';

/**
 * The two central-admin write routes that moved out of the tenant API (tenant
 * creation, entitlement revocation) leave an audit entry naming the central admin
 * that did it, and revocation of an unknown snapshot is a 404, not a 204.
 */
describe('central-admin audit trail for moved routes', () => {
  const request = { centralAdminId: 'ca-7' };

  it('POST /central/tenants logs tenant.created with the central admin as actor', async () => {
    const audit = { log: jest.fn() };
    const tenants = { create: jest.fn().mockResolvedValue({ id: 't-new', name: 'N', slug: 'n' }) };
    const controller = new CentralTenantController(
      {} as any,
      {} as any,
      {} as any,
      tenants as any,
      audit as any
    );

    await expect(controller.create({ name: 'N', slug: 'n' } as any, request)).resolves.toEqual({
      id: 't-new',
      name: 'N',
      slug: 'n',
    });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        actorType: 'user',
        actorId: 'ca-7',
        metadata: { principal: 'central_admin' },
        tenantId: 't-new',
        action: 'tenant.created',
        resourceId: 't-new',
      })
    );
  });

  describe('POST /central/entitlements/:id/revoke', () => {
    it('logs entitlement.revoked against the revoked tenant', async () => {
      const audit = { log: jest.fn() };
      const entitlements = { revokeSnapshot: jest.fn().mockResolvedValue({ tenantId: 't-1' }) };
      const controller = new CentralEntitlementController(
        {} as any,
        entitlements as any,
        audit as any
      );

      await controller.revoke('0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f', request);

      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: 'ca-7',
          metadata: { principal: 'central_admin' },
          tenantId: 't-1',
          action: 'entitlement.revoked',
        })
      );
    });

    it('answers 404 and logs nothing when no snapshot has that id', async () => {
      const audit = { log: jest.fn() };
      const entitlements = { revokeSnapshot: jest.fn().mockResolvedValue(null) };
      const controller = new CentralEntitlementController(
        {} as any,
        entitlements as any,
        audit as any
      );

      await expect(
        controller.revoke('0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f', request)
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(audit.log).not.toHaveBeenCalled();
    });

    it('validates :id with ParseUUIDPipe', () => {
      const args = Reflect.getMetadata(
        ROUTE_ARGS_METADATA,
        CentralEntitlementController,
        'revoke'
      ) as Record<string, { data?: string; pipes: unknown[] }>;
      const idArg = Object.values(args).find((a) => a.data === 'id');
      expect(idArg?.pipes.some((p) => p instanceof ParseUUIDPipe)).toBe(true);
    });
  });
});
