import { FiscalSettingsService } from './fiscal-settings.service';
import { FiscalSettingsController } from './fiscal-settings.controller';

// Chain stub: every select().from().where().limit() resolves to the next queued result. Only the
// response mapping is under test here; the SQL itself is proven in test/postgres.
function service(results: unknown[][]) {
  const queue = [...results];
  const chain: any = {};
  chain.select = () => chain;
  chain.from = () => chain;
  chain.where = () => chain;
  chain.limit = () => Promise.resolve(queue.shift() ?? []);
  return new FiscalSettingsService(chain, { log: jest.fn() } as any);
}

const LOC = '22222222-2222-4222-8222-222222222222';
const TENANT = '11111111-1111-4111-8111-111111111111';
const at = new Date('2026-12-18T10:00:00Z');

describe('GET /fiscal/storno-approval-threshold response', () => {
  it('without a row: all null, appliedThresholdMinor included', async () => {
    const res = await new FiscalSettingsController(service([[{ id: LOC }], []])).get(
      { locationId: LOC },
      { tenantId: TENANT }
    );
    expect(res).toEqual({
      locationId: LOC,
      thresholdMinor: 0,
      version: 0,
      appliedVersion: null,
      appliedThresholdMinor: null,
      appliedAt: null,
      updatedAt: null,
      updatedBy: null,
    });
  });

  it('with an acknowledged older version: current and confirmed values differ', async () => {
    const row = {
      tenantId: TENANT,
      locationId: LOC,
      stornoApprovalThresholdMinor: 200,
      version: 2,
      updatedBy: null,
      updatedAt: at,
      appliedVersion: 1,
      appliedThresholdMinor: 100,
      appliedAt: at,
    };
    const res = await new FiscalSettingsController(service([[{ id: LOC }], [row]])).get(
      { locationId: LOC },
      { tenantId: TENANT }
    );
    expect(res).toMatchObject({
      thresholdMinor: 200,
      version: 2,
      appliedVersion: 1,
      appliedThresholdMinor: 100,
    });
  });
});
