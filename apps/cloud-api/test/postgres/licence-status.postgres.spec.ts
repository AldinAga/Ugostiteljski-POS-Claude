import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { LicenceStatusService } from '../../src/modules/licence/licence-status.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * GET /licence/status counts rows per tenant. The tenant and "active" predicates live in SQL, so
 * this runs against a real database; a hand-rolled fake would not evaluate them.
 */
describe('LicenceStatusService (tenant-scoped usage and state)', () => {
  const HOUR = 3_600_000;
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: LicenceStatusService;

  async function tenant(label: string): Promise<string> {
    const id = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${id}, ${label}, ${label + '-' + id})`
    );
    return id;
  }

  async function location(tenantId: string, code: string, isActive = true) {
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId, name: 'LE ' + code })
      .returning();
    await db
      .insert(schema.locations)
      .values({ tenantId, legalEntityId: le.id, name: code, code, isActive });
  }

  async function device(tenantId: string, status: 'active' | 'revoked' = 'active') {
    await db.insert(schema.devices).values({
      tenantId,
      deviceType: 'pos',
      name: 'd-' + randomUUID(),
      credentialHash: randomUUID(),
      status,
    });
  }

  async function employee(tenantId: string, isActive = true) {
    await db.insert(schema.employees).values({ tenantId, firstName: 'E', isActive });
  }

  async function licence(tenantId: string, over: Record<string, unknown> = {}) {
    await db.insert(schema.tenantLicenceState).values({
      tenantId,
      subscriptionId: randomUUID(),
      status: 'active',
      modules: ['orders', 'catalog'],
      limits: { maxLocations: 3, maxDevices: null },
      currentPeriodEnd: new Date(Date.now() + HOUR),
      graceUntil: new Date(Date.now() + 2 * HOUR),
      ...over,
    });
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new LicenceStatusService(db as any);
  }, 180_000);

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('counts only the caller tenant, only active rows, and includes a second location', async () => {
    const a = await tenant('usage-a');
    const b = await tenant('usage-b');
    await location(a, 'A1');
    await location(a, 'A2');
    await location(a, 'A-off', false);
    await location(b, 'B1');
    await device(a);
    await device(a, 'revoked');
    await device(b);
    await device(b);
    // Three active employees (!= 2 locations, != 1 device) so swapping two counters fails.
    await employee(a);
    await employee(a);
    await employee(a);
    await employee(a, false);
    await employee(b);

    expect((await service.getStatus(a)).usage).toEqual({ locations: 2, devices: 1, users: 3 });
    expect((await service.getStatus(b)).usage).toEqual({ locations: 1, devices: 2, users: 1 });
  });

  it('does not show tenant A licence data to tenant B', async () => {
    const a = await tenant('iso-a');
    const b = await tenant('iso-b');
    await licence(a);

    const forB = await service.getStatus(b);
    expect(forB.state).toBe('NONE');
    expect(forB.modules).toEqual([]);
    expect(forB.limits).toEqual({});
    expect(forB.currentPeriodEnd).toBeNull();
    expect(forB.graceUntil).toBeNull();

    const forA = await service.getStatus(a);
    expect(forA.state).toBe('VALID');
    expect(forA.modules).toEqual(['orders', 'catalog']);
    expect(forA.limits).toEqual({ maxLocations: 3, maxDevices: null });
  });

  it('reports EXPIRED for a lapsed licence and GRACE inside the grace window', async () => {
    const expired = await tenant('expired');
    await licence(expired, { status: 'expired' });
    const lapsed = await tenant('lapsed');
    await licence(lapsed, { graceUntil: new Date(Date.now() - HOUR) });
    const grace = await tenant('grace');
    await licence(grace, { currentPeriodEnd: new Date(Date.now() - HOUR) });

    expect((await service.getStatus(expired)).state).toBe('EXPIRED');
    expect((await service.getStatus(lapsed)).state).toBe('EXPIRED');
    const g = await service.getStatus(grace);
    expect(g.state).toBe('GRACE');
    expect(new Date(g.graceUntil!).getTime()).toBeGreaterThan(Date.now());
    expect(new Date(g.currentPeriodEnd!).getTime()).toBeLessThan(Date.now());
  });

  it('answers NONE when the tenant has no licence row', async () => {
    const t = await tenant('none');
    expect((await service.getStatus(t)).state).toBe('NONE');
  });
});
