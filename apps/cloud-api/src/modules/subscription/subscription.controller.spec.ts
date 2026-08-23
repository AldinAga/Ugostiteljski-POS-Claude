import { SubscriptionController } from './subscription.controller';
import { ForbiddenException, NotFoundException } from '@nestjs/common';

describe('SubscriptionController (tenant isolation)', () => {
  let subscriptionService: any;
  let controller: SubscriptionController;

  beforeEach(() => {
    subscriptionService = { getCurrentForTenant: jest.fn(), findById: jest.fn() };
    controller = new SubscriptionController(subscriptionService);
  });

  it('no longer exposes create/updatePlan/cancel at all (moved to /central/subscriptions)', () => {
    expect((controller as any).create).toBeUndefined();
    expect((controller as any).updatePlan).toBeUndefined();
    expect((controller as any).cancel).toBeUndefined();
  });

  describe('getCurrent (GET /subscriptions/tenant/:tenantId)', () => {
    it("rejects a path tenantId that does not match the caller's own request.tenantId", async () => {
      const request = { tenantId: 'tenant-A' };
      await expect(controller.getCurrent('tenant-B', request)).rejects.toBeInstanceOf(
        ForbiddenException
      );
      expect(subscriptionService.getCurrentForTenant).not.toHaveBeenCalled();
    });

    it("resolves via request.tenantId (the authenticated caller's own tenant), not the path param", async () => {
      const request = { tenantId: 'tenant-A' };
      subscriptionService.getCurrentForTenant.mockResolvedValueOnce({
        id: 'sub-1',
        tenantId: 'tenant-A',
      });

      const result = await controller.getCurrent('tenant-A', request);

      expect(subscriptionService.getCurrentForTenant).toHaveBeenCalledWith('tenant-A');
      expect(result).toEqual({ id: 'sub-1', tenantId: 'tenant-A' });
    });
  });

  describe('findById (GET /subscriptions/:id)', () => {
    it('404s (not 403) when the subscription belongs to a DIFFERENT tenant, to avoid confirming it exists', async () => {
      const request = { tenantId: 'tenant-A' };
      subscriptionService.findById.mockResolvedValueOnce({ id: 'sub-1', tenantId: 'tenant-OTHER' });

      await expect(controller.findById('sub-1', request)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('404s when the subscription does not exist at all', async () => {
      const request = { tenantId: 'tenant-A' };
      subscriptionService.findById.mockResolvedValueOnce(undefined);

      await expect(controller.findById('sub-1', request)).rejects.toBeInstanceOf(NotFoundException);
    });

    it("returns the subscription when it belongs to the caller's own tenant", async () => {
      const request = { tenantId: 'tenant-A' };
      const subscription = { id: 'sub-1', tenantId: 'tenant-A' };
      subscriptionService.findById.mockResolvedValueOnce(subscription);

      const result = await controller.findById('sub-1', request);
      expect(result).toBe(subscription);
    });
  });
});
