import { CentralSubscriptionService } from './central-subscription.service';
import { NotFoundException } from '@nestjs/common';
import { chain } from './test-helpers';
import { ALL_MODULES } from '@pos/module-registry';

describe('CentralSubscriptionService', () => {
  let db: any;
  let subscriptionService: any;
  let planService: any;
  let entitlementService: any;
  let service: CentralSubscriptionService;

  const tenant = { id: 'tenant-1', name: 'Tenant One' };
  const plan = { id: 'plan-1', name: 'Pro', features: ['orders', 'catalog'] };
  const subscription = {
    id: 'sub-1',
    tenantId: 'tenant-1',
    planId: 'plan-1',
    status: 'active',
    currentPeriodStart: new Date('2026-01-01'),
    currentPeriodEnd: new Date('2026-02-01'),
    cancelAtPeriodEnd: false,
    trialEnd: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
  };

  beforeEach(() => {
    db = { select: jest.fn() };
    subscriptionService = {
      create: jest.fn(),
      updatePlan: jest.fn(),
      cancelAtPeriodEnd: jest.fn(),
      setStatus: jest.fn(),
      findById: jest.fn(),
      getCurrentForTenant: jest.fn(),
    };
    planService = { findRawById: jest.fn() };
    entitlementService = { issueSnapshot: jest.fn() };
    service = new CentralSubscriptionService(db, subscriptionService, planService, entitlementService);
  });

  /** Queues the two `select`s `toView()` always issues: tenant, then plan. */
  function queueToViewSelects() {
    db.select.mockReturnValueOnce(chain([tenant])); // tenant
    db.select.mockReturnValueOnce(chain([plan])); // plan
  }

  describe('create', () => {
    it('creates the subscription, then issues a signed entitlement snapshot built from the plan features against the full module catalog', async () => {
      subscriptionService.create.mockResolvedValueOnce(subscription);
      planService.findRawById.mockResolvedValueOnce(plan);
      db.select.mockReturnValueOnce(chain([{ value: 2 }])); // existing snapshot count for tenant
      queueToViewSelects();

      const result = await service.create({ tenantId: 'tenant-1', planId: 'plan-1', billingMode: 'MANUAL' });

      expect(subscriptionService.create).toHaveBeenCalledWith({ tenantId: 'tenant-1', planId: 'plan-1' });
      expect(planService.findRawById).toHaveBeenCalledWith('plan-1');

      expect(entitlementService.issueSnapshot).toHaveBeenCalledTimes(1);
      const [tenantIdArg, subArg, planArg, moduleEntitlementsArg, optionsArg] = entitlementService.issueSnapshot.mock.calls[0];
      expect(tenantIdArg).toBe('tenant-1');
      expect(subArg).toBe(subscription);
      expect(planArg).toBe(plan);
      expect(optionsArg).toEqual({ revision: 3 }); // 2 existing snapshots + 1

      // Every module in the real catalog is represented, entitled iff in plan.features.
      expect(moduleEntitlementsArg).toHaveLength(Object.keys(ALL_MODULES).length);
      expect(moduleEntitlementsArg).toContainEqual({ moduleId: 'orders', entitled: true });
      expect(moduleEntitlementsArg).toContainEqual({ moduleId: 'catalog', entitled: true });
      expect(moduleEntitlementsArg).toContainEqual({ moduleId: 'payments', entitled: false });

      expect(result).toMatchObject({ id: 'sub-1', tenantId: 'tenant-1', tenantName: 'Tenant One', planId: 'plan-1', planName: 'Pro', status: 'ACTIVE' });
    });

    it('starts the revision at 1 when the tenant has no prior snapshots', async () => {
      subscriptionService.create.mockResolvedValueOnce(subscription);
      planService.findRawById.mockResolvedValueOnce(plan);
      db.select.mockReturnValueOnce(chain([{ value: 0 }]));
      queueToViewSelects();

      await service.create({ tenantId: 'tenant-1', planId: 'plan-1' });

      const [, , , , optionsArg] = entitlementService.issueSnapshot.mock.calls[0];
      expect(optionsArg).toEqual({ revision: 1 });
    });
  });

  describe('updatePlan', () => {
    it('throws NotFoundException when the subscription does not exist', async () => {
      subscriptionService.findById.mockResolvedValueOnce(undefined);
      await expect(service.updatePlan('missing', 'plan-2')).rejects.toBeInstanceOf(NotFoundException);
      expect(entitlementService.issueSnapshot).not.toHaveBeenCalled();
    });

    it('re-issues a snapshot against the NEW plan after changing plans', async () => {
      subscriptionService.findById.mockResolvedValueOnce(subscription);
      const newPlan = { id: 'plan-2', name: 'Enterprise', features: ['orders', 'catalog', 'inventory'] };
      const updated = { ...subscription, planId: 'plan-2' };
      subscriptionService.updatePlan.mockResolvedValueOnce(updated);
      planService.findRawById.mockResolvedValueOnce(newPlan);
      db.select.mockReturnValueOnce(chain([{ value: 1 }]));
      db.select.mockReturnValueOnce(chain([tenant]));
      db.select.mockReturnValueOnce(chain([newPlan]));

      await service.updatePlan('sub-1', 'plan-2');

      expect(subscriptionService.updatePlan).toHaveBeenCalledWith('sub-1', 'plan-2');
      const [, , planArg, moduleEntitlementsArg] = entitlementService.issueSnapshot.mock.calls[0];
      expect(planArg).toBe(newPlan);
      expect(moduleEntitlementsArg).toContainEqual({ moduleId: 'inventory', entitled: true });
    });
  });

  describe('cancel', () => {
    it('flips cancelAtPeriodEnd WITHOUT re-issuing an entitlement snapshot (status/entitlements unchanged until period end)', async () => {
      subscriptionService.findById.mockResolvedValueOnce(subscription);
      subscriptionService.cancelAtPeriodEnd.mockResolvedValueOnce({ ...subscription, cancelAtPeriodEnd: true });
      queueToViewSelects();

      const result = await service.cancel('sub-1');

      expect(subscriptionService.cancelAtPeriodEnd).toHaveBeenCalledWith('sub-1');
      expect(entitlementService.issueSnapshot).not.toHaveBeenCalled();
      expect(result.cancelAtPeriodEnd).toBe(true);
    });

    it('throws NotFoundException for an unknown subscription id', async () => {
      subscriptionService.findById.mockResolvedValueOnce(undefined);
      await expect(service.cancel('missing')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('setStatus', () => {
    it('changes status AND re-issues a snapshot reflecting the new status', async () => {
      subscriptionService.findById.mockResolvedValueOnce(subscription);
      const suspended = { ...subscription, status: 'suspended' };
      subscriptionService.setStatus.mockResolvedValueOnce(suspended);
      planService.findRawById.mockResolvedValueOnce(plan);
      db.select.mockReturnValueOnce(chain([{ value: 0 }]));
      queueToViewSelects();

      const result = await service.setStatus('sub-1', 'suspended');

      expect(subscriptionService.setStatus).toHaveBeenCalledWith('sub-1', 'suspended');
      expect(entitlementService.issueSnapshot).toHaveBeenCalledTimes(1);
      expect(result.status).toBe('SUSPENDED');
    });
  });
});
