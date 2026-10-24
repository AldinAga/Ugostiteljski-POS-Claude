import { randomUUID } from 'node:crypto';
import * as schema from '../../src/database/schema';
import { LicenceStateService } from '../../src/modules/licence/licence-state.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real SQL on purpose: LicenceStateService decides every request's licence from a single
 * `WHERE tenant_id = $1`. A hand-rolled fake DB ignores that predicate and would stay green with
 * the predicate deleted, which is exactly the cross-tenant leak this proves cannot happen.
 */
describe('LicenceStateService — tenant scoping (real SQL)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: LicenceStateService;

  const HOUR = 3_600_000;
  const NOW = new Date();
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const tenantC = randomUUID();

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new LicenceStateService(db);
    for (const [id, name] of [
      [tenantA, 'A'],
      [tenantB, 'B'],
      [tenantC, 'C'],
    ]) {
      await db.insert(schema.tenants).values({ id, name, slug: `lic-iso-${id.slice(0, 8)}` });
    }
    // A is a healthy licence with modules; B is expired with none. If B ever received A's row
    // it would be unlocked, which is the failure this test exists to catch.
    await db.insert(schema.tenantLicenceState).values({
      tenantId: tenantA,
      subscriptionId: randomUUID(),
      status: 'active',
      modules: ['orders', 'payments'],
      limits: { locations: 2 },
      currentPeriodEnd: new Date(NOW.getTime() + HOUR),
      graceUntil: new Date(NOW.getTime() + 2 * HOUR),
      checkedAt: NOW,
    });
    await db.insert(schema.tenantLicenceState).values({
      tenantId: tenantB,
      subscriptionId: randomUUID(),
      status: 'expired',
      modules: [],
      limits: {},
      checkedAt: NOW,
    });
    // tenantC has no licence row at all.
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it("gives tenant A its own licence and never anyone else's", async () => {
    const a = await service.getForTenant(tenantA, NOW);
    expect(a.state).toBe('VALID');
    expect([...a.modules].sort()).toEqual(['orders', 'payments']);
  });

  it("never hands tenant A's licence to tenant B (B stays expired, with no modules)", async () => {
    const b = await service.getForTenant(tenantB, NOW);
    expect(b.state).toBe('EXPIRED');
    expect(b.modules.size).toBe(0);
  });

  it('a tenant without a row is NONE even though other tenants have licences', async () => {
    const c = await service.getForTenant(tenantC, NOW);
    expect(c.state).toBe('NONE');
    expect(c.modules.size).toBe(0);
  });
});
