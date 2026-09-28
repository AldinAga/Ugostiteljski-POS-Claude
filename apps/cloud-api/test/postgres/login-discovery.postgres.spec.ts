import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import {
  LoginDiscoveryService,
  MAX_DISCOVERY_CANDIDATES,
} from '../../src/modules/auth/login-discovery.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * The candidate query is the only place that keeps inactive employees,
 * suspended/deleted tenants and password-less rows out of discovery, and the
 * only place that caps argon2 work per request. The unit spec stubs it, so the
 * predicates are proven here against real SQL.
 *
 * The hasher is faked (stored hash 'good' verifies, anything else does not) so
 * every excluded row carries the CORRECT password: a row that leaks through
 * the query would be returned, not silently filtered by a failed verify.
 */
describe('LoginDiscoveryService candidate query (real Postgres)', () => {
  const run = randomUUID().slice(0, 8);
  const email = `disc-${run}@demo.rs`;
  const verify = jest.fn(async (_plain: string, stored: string) => stored === 'good');
  const hasher: any = { verify, hash: async () => 'dummy' };

  async function tenant(name: string, status = 'active'): Promise<string> {
    const db = await getPostgresTestDb();
    const id = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug, status) values (${id}, ${name}, ${'disc-' + id}, ${status})`
    );
    return id;
  }

  async function employee(
    tenantId: string,
    opts: { active?: boolean; hash?: string | null; mail?: string } = {}
  ) {
    const db = await getPostgresTestDb();
    await db.execute(
      sql`insert into employees (id, tenant_id, first_name, email, password_hash, is_active)
          values (${randomUUID()}, ${tenantId}, 'x', ${opts.mail ?? email},
                  ${opts.hash === undefined ? 'good' : opts.hash}, ${opts.active ?? true})`
    );
  }

  let eligible: string;

  beforeAll(async () => {
    eligible = await tenant(`Eligible ${run}`);
    await employee(eligible);

    await employee(await tenant(`Inactive ${run}`), { active: false });
    await employee(await tenant(`Suspended ${run}`, 'suspended'));
    await employee(await tenant(`Deleted ${run}`, 'deleted'));
    await employee(await tenant(`NullHash ${run}`), { hash: null });
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  beforeEach(() => verify.mockClear());

  it('returns only the active employee in an active tenant with a password hash', async () => {
    const db = await getPostgresTestDb();
    const service = new LoginDiscoveryService(db as any, hasher);
    await expect(service.discover(`  ${email} `, 'pw')).resolves.toEqual([
      { tenantId: eligible, tenantName: `Eligible ${run}` },
    ]);
    // A null-hash row cannot "verify", so the result alone would not notice it
    // leaking through; it must never even reach the hasher (the real argon2
    // verify is not specified for a null stored hash).
    expect(
      verify.mock.calls.filter(([, stored]) => stored !== 'good' && stored !== 'dummy')
    ).toEqual([]);
  });

  it('caps the candidates at MAX_DISCOVERY_CANDIDATES when 11 tenants match', async () => {
    const many = `many-${run}@demo.rs`;
    for (let i = 0; i < MAX_DISCOVERY_CANDIDATES + 1; i++) {
      await employee(await tenant(`Many ${i} ${run}`), { mail: many });
    }
    const db = await getPostgresTestDb();
    const service = new LoginDiscoveryService(db as any, hasher);
    const out = await service.discover(many, 'pw');
    expect(out).toHaveLength(MAX_DISCOVERY_CANDIDATES);
    expect(verify.mock.calls.filter(([, stored]) => stored === 'good')).toHaveLength(
      MAX_DISCOVERY_CANDIDATES
    );
  });

  it('picks a deterministic set of candidates (oldest tenants first) rather than an arbitrary 10 of 11', async () => {
    const many = `order-${run}@demo.rs`;
    for (let i = 0; i < MAX_DISCOVERY_CANDIDATES + 1; i++) {
      // Sequential inserts get strictly increasing created_at, so the
      // deterministic ORDER BY tenants.created_at, tenants.id means the
      // LAST-created tenant ("Order 10") is the one left out every time.
      await employee(await tenant(`Order ${i} ${run}`), { mail: many });
    }
    const db = await getPostgresTestDb();
    const service = new LoginDiscoveryService(db as any, hasher);
    const first = await service.discover(many, 'pw');
    const second = await service.discover(many, 'pw');
    expect(first.map((t) => t.tenantName).sort()).toEqual(second.map((t) => t.tenantName).sort());
    expect(first.map((t) => t.tenantName)).not.toContain(
      `Order ${MAX_DISCOVERY_CANDIDATES} ${run}`
    );
  });
});
