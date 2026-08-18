import { CentralHealthService } from './central-health.service';
import { chain } from './test-helpers';

describe('CentralHealthService', () => {
  let db: any;
  let service: CentralHealthService;

  beforeEach(() => {
    db = { select: jest.fn() };
    service = new CentralHealthService(db);
  });

  /**
   * Queues the 10 count() queries `getSummary` issues, in the exact order the service
   * fires them (see `Promise.all` in central-health.service.ts): active tenants,
   * trialing subscriptions, expiring-soon subscriptions, canceled ("expired")
   * subscriptions, suspended subscriptions, active locations, pos devices, kds devices,
   * total active gateways, online (fresh-heartbeat) gateways.
   */
  function queueCounts(values: number[]) {
    values.forEach((v) => db.select.mockReturnValueOnce(chain([{ value: v }])));
  }

  it('computes every real-signal field from the corresponding count() query, in order', async () => {
    queueCounts([12, 3, 2, 1, 1, 20, 40, 15, 5, 3]);

    const result = await service.getSummary();

    expect(result.activeTenants).toBe(12);
    expect(result.trialTenants).toBe(3);
    expect(result.subscriptionsExpiring).toBe(2);
    expect(result.expired).toBe(1);
    expect(result.suspended).toBe(1);
    expect(result.activeLocations).toBe(20);
    expect(result.posDevices).toBe(40);
    expect(result.kdsDevices).toBe(15);
  });

  it('derives onlineGateways/offlineGateways from active-gateway and fresh-heartbeat counts (real signal via POST /devices/:id/heartbeat)', async () => {
    // 5 active gateways total, 3 have heartbeated within the online window -> 2 offline
    queueCounts([0, 0, 0, 0, 0, 0, 0, 0, 5, 3]);

    const result = await service.getSummary();

    expect(result.onlineGateways).toBe(3);
    expect(result.offlineGateways).toBe(2);
  });

  it('returns 0/0 for online/offline gateways when there are no active gateways', async () => {
    queueCounts([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

    const result = await service.getSummary();

    expect(result.onlineGateways).toBe(0);
    expect(result.offlineGateways).toBe(0);
    expect(result.entitlementSyncFailures).toBe(0);
    expect(result.criticalFleetWarnings).toBe(0);
  });

  it('defaults missing/undefined count rows to 0', async () => {
    for (let i = 0; i < 10; i++) db.select.mockReturnValueOnce(chain([]));

    const result = await service.getSummary();
    expect(result.activeTenants).toBe(0);
    expect(result.posDevices).toBe(0);
    expect(result.onlineGateways).toBe(0);
    expect(result.offlineGateways).toBe(0);
  });
});
