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
    service = new CentralSubscriptionService(
      db,
      subscriptionService,
      planService,
      entitlementService
    );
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

      const result = await service.create({
        tenantId: 'tenant-1',
        planId: 'plan-1',
        billingMode: 'MANUAL',
      });

      expect(subscriptionService.create).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        planId: 'plan-1',
      });
      expect(planService.findRawById).toHaveBeenCalledWith('plan-1');

      expect(entitlementService.issueSnapshot).toHaveBeenCalledTimes(1);
      const [tenantIdArg, subArg, planArg, moduleEntitlementsArg, optionsArg] =
        entitlementService.issueSnapshot.mock.calls[0];
      expect(tenantIdArg).toBe('tenant-1');
      expect(subArg).toBe(subscription);
      expect(planArg).toBe(plan);
      expect(optionsArg).toEqual({ revision: 3 }); // 2 existing snapshots + 1

      // Every module in the real catalog is represented, entitled iff in plan.features.
      expect(moduleEntitlementsArg).toHaveLength(Object.keys(ALL_MODULES).length);
      expect(moduleEntitlementsArg).toContainEqual({ moduleId: 'orders', entitled: true });
      expect(moduleEntitlementsArg).toContainEqual({ moduleId: 'catalog', entitled: true });
      expect(moduleEntitlementsArg).toContainEqual({ moduleId: 'payments', entitled: false });
      // Core modules are entitled even though the plan does not list them.
      expect(moduleEntitlementsArg).toContainEqual({ moduleId: 'identity', entitled: true });

      expect(result).toMatchObject({
        id: 'sub-1',
        tenantId: 'tenant-1',
        tenantName: 'Tenant One',
        planId: 'plan-1',
        planName: 'Pro',
        status: 'ACTIVE',
      });
    });

    it('entitles identity and the plan modules when the plan row holds the legacy object map (real seed shape, normalized by CentralPlanService)', async () => {
      const { CentralPlanService } = await import('./central-plan.service');
      const planDb = {
        select: jest.fn().mockReturnValueOnce(
          chain([
            {
              id: 'plan-1',
              name: 'Pro',
              features: { kds: true, fiscal: false, devices: 5, locations: 3 },
            },
          ])
        ),
      };
      const realPlanService = new CentralPlanService(planDb as any);
      service = new CentralSubscriptionService(
        db,
        subscriptionService,
        realPlanService,
        entitlementService
      );
      subscriptionService.create.mockResolvedValueOnce(subscription);
      db.select.mockReturnValueOnce(chain([{ value: 0 }]));
      queueToViewSelects();

      await service.create({ tenantId: 'tenant-1', planId: 'plan-1', billingMode: 'MANUAL' });

      const moduleEntitlementsArg = entitlementService.issueSnapshot.mock.calls[0][3];
      const entitled = (id: string) =>
        moduleEntitlementsArg.find((m: any) => m.moduleId === id)?.entitled;
      expect(entitled('identity')).toBe(true);
      expect(entitled('orders')).toBe(true);
      expect(entitled('production')).toBe(true);
      expect(entitled('fiscalization')).toBe(false);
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
      await expect(service.updatePlan('missing', 'plan-2')).rejects.toBeInstanceOf(
        NotFoundException
      );
      expect(entitlementService.issueSnapshot).not.toHaveBeenCalled();
    });

    it('re-issues a snapshot against the NEW plan after changing plans', async () => {
      subscriptionService.findById.mockResolvedValueOnce(subscription);
      const newPlan = {
        id: 'plan-2',
        name: 'Enterprise',
        features: ['orders', 'catalog', 'inventory'],
      };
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
      subscriptionService.cancelAtPeriodEnd.mockResolvedValueOnce({
        ...subscription,
        cancelAtPeriodEnd: true,
      });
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

  /**
   * Revision used to be COUNT(existing snapshots) + 1, read non-transactionally. Two concurrent
   * mutations for the same tenant could both read the same count and both issue a distinct
   * signed snapshot claiming the same revision, with no unique constraint to catch it.
   *
   * It is now MAX(revision) + 1, and migration 0015 adds a UNIQUE index on
   * (tenant_id, (payload->>'revision')::int) so the database — not the read — is the guard.
   * The loser of the race gets a 23505 and is retried against a freshly re-read MAX.
   */
  describe('entitlement snapshot revision allocation', () => {
    /** Queues `nextRevisionFor`'s MAX(revision) select. */
    function queueMaxRevision(value: number) {
      db.select.mockReturnValueOnce(chain([{ value }]));
    }

    it('derives the revision from MAX(revision) + 1, not from a row count', async () => {
      subscriptionService.findById.mockResolvedValueOnce(subscription);
      subscriptionService.setStatus.mockResolvedValueOnce(subscription);
      planService.findRawById.mockResolvedValueOnce(plan);
      // Only 2 snapshot rows survive, but the highest revision ever issued is 7 — a COUNT-based
      // implementation would hand out revision 3 and collide with history.
      queueMaxRevision(7);
      queueToViewSelects();

      await service.setStatus('sub-1', 'active');

      const [, , , , optionsArg] = entitlementService.issueSnapshot.mock.calls[0];
      expect(optionsArg).toEqual({ revision: 8 });
    });

    it('retries with a re-read MAX when a concurrent writer already claimed that revision (23505)', async () => {
      subscriptionService.findById.mockResolvedValueOnce(subscription);
      subscriptionService.setStatus.mockResolvedValueOnce(subscription);
      planService.findRawById.mockResolvedValueOnce(plan);

      // First attempt reads MAX=4 -> tries revision 5 -> loses the race to a concurrent
      // mutation that already inserted revision 5. Second attempt re-reads MAX (now 5).
      queueMaxRevision(4);
      queueMaxRevision(5);
      queueToViewSelects();

      entitlementService.issueSnapshot
        .mockRejectedValueOnce(
          Object.assign(new Error('duplicate key value violates unique constraint'), {
            code: '23505',
          })
        )
        .mockResolvedValueOnce({ id: 'snap-1' });

      await service.setStatus('sub-1', 'active');

      expect(entitlementService.issueSnapshot).toHaveBeenCalledTimes(2);
      expect(entitlementService.issueSnapshot.mock.calls[0][4]).toEqual({ revision: 5 });
      // The retry must NOT reuse 5 — that is exactly the duplicate-revision bug.
      expect(entitlementService.issueSnapshot.mock.calls[1][4]).toEqual({ revision: 6 });
    });

    it('unwraps a 23505 hidden behind a wrapper error `cause` and still retries', async () => {
      subscriptionService.findById.mockResolvedValueOnce(subscription);
      subscriptionService.setStatus.mockResolvedValueOnce(subscription);
      planService.findRawById.mockResolvedValueOnce(plan);
      queueMaxRevision(1);
      queueMaxRevision(2);
      queueToViewSelects();

      entitlementService.issueSnapshot
        .mockRejectedValueOnce(
          Object.assign(new Error('Failed query'), { cause: { code: '23505' } })
        )
        .mockResolvedValueOnce({ id: 'snap-1' });

      await service.setStatus('sub-1', 'active');

      expect(entitlementService.issueSnapshot).toHaveBeenCalledTimes(2);
      expect(entitlementService.issueSnapshot.mock.calls[1][4]).toEqual({ revision: 3 });
    });

    it('gives up after the retry budget rather than looping forever', async () => {
      subscriptionService.findById.mockResolvedValueOnce(subscription);
      subscriptionService.setStatus.mockResolvedValueOnce(subscription);
      planService.findRawById.mockResolvedValueOnce(plan);
      for (let i = 0; i < 10; i++) queueMaxRevision(1);

      entitlementService.issueSnapshot.mockRejectedValue(
        Object.assign(new Error('duplicate key value violates unique constraint'), {
          code: '23505',
        })
      );

      await expect(service.setStatus('sub-1', 'active')).rejects.toThrow('duplicate key');
      expect(entitlementService.issueSnapshot).toHaveBeenCalledTimes(4);
    });

    it('does NOT retry an unrelated failure', async () => {
      subscriptionService.findById.mockResolvedValueOnce(subscription);
      subscriptionService.setStatus.mockResolvedValueOnce(subscription);
      planService.findRawById.mockResolvedValueOnce(plan);
      queueMaxRevision(1);

      entitlementService.issueSnapshot.mockRejectedValueOnce(
        new Error('Entitlement signing key not configured')
      );

      await expect(service.setStatus('sub-1', 'active')).rejects.toThrow(
        'Entitlement signing key not configured'
      );
      expect(entitlementService.issueSnapshot).toHaveBeenCalledTimes(1);
    });
  });
});
