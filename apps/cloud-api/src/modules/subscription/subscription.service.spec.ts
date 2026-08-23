import { SubscriptionService } from './subscription.service';
import { chain } from '../central-admin/test-helpers';

/**
 * Covers the Phase 6 `subscription` notification producer wired into
 * SubscriptionService (catalog entries `subscription.suspended` and
 * `subscription.entitlement_changed` in DEFAULT_RULE_CATALOG).
 *
 * Same three properties the inventory/KDS producer tests assert: the event
 * fires with the right payload/dedupKey on the real trigger, does NOT re-fire
 * on a repeat that isn't a new crossing, and fires `recovered: true` on the
 * SAME dedupKey when the condition clears.
 */
describe('SubscriptionService — notification producer (Phase 6)', () => {
  let db: any;
  let notifications: { raiseEvent: jest.Mock };
  let service: SubscriptionService;

  const SUB_ID = 'sub-1';
  const TENANT = 'tenant-1';

  const subscription = (overrides: Record<string, unknown> = {}) => ({
    id: SUB_ID,
    tenantId: TENANT,
    planId: 'plan-1',
    status: 'active',
    currentPeriodEnd: new Date('2026-02-01'),
    ...overrides,
  });

  beforeEach(() => {
    db = { select: jest.fn(), update: jest.fn() };
    notifications = { raiseEvent: jest.fn().mockResolvedValue({ evaluation: {}, deliveries: [] }) };
    service = new SubscriptionService(db, notifications as any);
  });

  describe('setStatus', () => {
    /** Queues findById's select, then the update that returns the new row. */
    function prime(previous: any, updated: any) {
      db.select.mockReturnValueOnce(chain([previous]));
      db.update.mockReturnValueOnce(chain([updated]));
    }

    it('fires subscription.suspended on the active -> suspended crossing with the {eventType}:{entityId} dedupKey', async () => {
      prime(subscription({ status: 'active' }), subscription({ status: 'suspended' }));

      await service.setStatus(SUB_ID, 'suspended');

      expect(notifications.raiseEvent).toHaveBeenCalledTimes(1);
      expect(notifications.raiseEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: TENANT,
          eventType: 'subscription.suspended',
          dedupKey: `subscription.suspended:${SUB_ID}`,
          recovered: false,
          payload: expect.objectContaining({
            subscriptionId: SUB_ID,
            previousStatus: 'active',
            status: 'suspended',
          }),
        })
      );
    });

    it('does NOT re-fire when an already-suspended subscription is set to suspended again (not a new crossing)', async () => {
      prime(subscription({ status: 'suspended' }), subscription({ status: 'suspended' }));

      await service.setStatus(SUB_ID, 'suspended');

      expect(notifications.raiseEvent).not.toHaveBeenCalled();
    });

    it('does NOT fire for a status change that neither enters nor leaves suspended (active -> past_due)', async () => {
      prime(subscription({ status: 'active' }), subscription({ status: 'past_due' }));

      await service.setStatus(SUB_ID, 'past_due');

      expect(notifications.raiseEvent).not.toHaveBeenCalled();
    });

    it('fires a recovered:true event on the SAME dedupKey when the subscription leaves suspended', async () => {
      prime(subscription({ status: 'suspended' }), subscription({ status: 'active' }));

      await service.setStatus(SUB_ID, 'active');

      expect(notifications.raiseEvent).toHaveBeenCalledTimes(1);
      expect(notifications.raiseEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'subscription.suspended',
          dedupKey: `subscription.suspended:${SUB_ID}`,
          recovered: true,
        })
      );
    });

    it('does not let a notification-pipeline failure break the status change that already committed', async () => {
      prime(subscription({ status: 'active' }), subscription({ status: 'suspended' }));
      notifications.raiseEvent.mockRejectedValueOnce(new Error('queue down'));

      await expect(service.setStatus(SUB_ID, 'suspended')).resolves.toBeDefined();
    });
  });

  describe('checkExpiry', () => {
    it('fires subscription.suspended for every subscription it expires (each row is by construction an active -> suspended crossing)', async () => {
      db.select.mockReturnValueOnce(
        chain([subscription({ id: 'sub-a' }), subscription({ id: 'sub-b', tenantId: 'tenant-2' })])
      );
      db.update.mockReturnValue(chain([]));

      const count = await service.checkExpiry();

      expect(count).toBe(2);
      const calls = notifications.raiseEvent.mock.calls.map((c: any[]) => c[0]);
      expect(calls.map((e: any) => e.dedupKey)).toEqual([
        'subscription.suspended:sub-a',
        'subscription.suspended:sub-b',
      ]);
      expect(calls[1]).toMatchObject({
        tenantId: 'tenant-2',
        recovered: false,
        payload: expect.objectContaining({
          previousStatus: 'active',
          status: 'suspended',
          reason: 'period_ended',
        }),
      });
    });

    it('raises nothing when no subscription has expired', async () => {
      db.select.mockReturnValueOnce(chain([]));

      await expect(service.checkExpiry()).resolves.toBe(0);
      expect(notifications.raiseEvent).not.toHaveBeenCalled();
    });
  });

  describe('updatePlan', () => {
    it('fires subscription.entitlement_changed when the plan actually changes', async () => {
      db.select.mockReturnValueOnce(chain([subscription({ planId: 'plan-1' })]));
      db.update.mockReturnValueOnce(chain([subscription({ planId: 'plan-2' })]));

      await service.updatePlan(SUB_ID, 'plan-2');

      expect(notifications.raiseEvent).toHaveBeenCalledTimes(1);
      expect(notifications.raiseEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: TENANT,
          eventType: 'subscription.entitlement_changed',
          dedupKey: `subscription.entitlement_changed:${SUB_ID}`,
          payload: expect.objectContaining({ previousPlanId: 'plan-1', planId: 'plan-2' }),
        })
      );
    });

    it('does NOT fire when the same plan is re-saved (not a real entitlement change)', async () => {
      db.select.mockReturnValueOnce(chain([subscription({ planId: 'plan-1' })]));
      db.update.mockReturnValueOnce(chain([subscription({ planId: 'plan-1' })]));

      await service.updatePlan(SUB_ID, 'plan-1');

      expect(notifications.raiseEvent).not.toHaveBeenCalled();
    });
  });

  it('is a silent no-op when no NotificationsService is injected (raw `new SubscriptionService(db)`)', async () => {
    const bare = new SubscriptionService(db);
    db.select.mockReturnValueOnce(chain([subscription({ status: 'active' })]));
    db.update.mockReturnValueOnce(chain([subscription({ status: 'suspended' })]));

    await expect(bare.setStatus(SUB_ID, 'suspended')).resolves.toBeDefined();
  });
});
