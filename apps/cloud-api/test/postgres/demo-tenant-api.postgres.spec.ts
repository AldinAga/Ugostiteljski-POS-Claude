import * as crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import {
  DemoTenantService,
  demoSlugForKey,
  type DemoAudit,
} from '../../src/modules/demo-tenant/demo-tenant.service';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';
import { createTenantShell } from './demo-fixtures';

/**
 * The HTTP entry of the demo lifecycle (internal/demo-tenants) on top of DemoTenantService:
 * idempotent create, the cap on demos, and the audit rows. Real SQL: the claim and the limit are
 * predicates the in-memory harnesses cannot evaluate.
 */
describe('Demo tenant API semantics (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: DemoTenantService;
  const audit: DemoAudit = { actorId: 'internal:demo-admin', operator: 'tester' };
  const key = () => `key-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  beforeAll(async () => {
    process.env.PIN_LOOKUP_KEY ??= 'p'.repeat(40);
    db = await getPostgresTestDb();
    service = new DemoTenantService(db as any);
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  const demoCount = async () =>
    Number(
      (
        (await db.execute(
          sql`select count(*)::int as n from tenants where is_demo`
        )) as unknown as { rows: Array<{ n: number }> }
      ).rows[0].n
    );
  const auditRows = (resourceId: string, action: string) =>
    db
      .select()
      .from(schema.auditLogs)
      .where(and(eq(schema.auditLogs.resourceId, resourceId), eq(schema.auditLogs.action, action)));
  const tenantsWithSlug = (slug: string) =>
    db.select().from(schema.tenants).where(eq(schema.tenants.slug, slug));

  it('create writes one audit row: internal identity as actor, operator in metadata', async () => {
    const k = key();
    const res = await service.createIdempotent(
      { name: 'Demo A', idempotencyKey: k, maxDemos: (await demoCount()) + 5 },
      audit
    );
    expect(res.replayed).toBe(false);
    if (res.replayed) return;

    const [row] = await auditRows(res.credentials.tenantId, 'demo_tenant.create');
    expect(row).toMatchObject({
      actorType: 'system',
      actorId: 'internal:demo-admin',
      tenantId: res.credentials.tenantId,
      resourceType: 'tenant',
    });
    expect(row.metadata).toMatchObject({ operator: 'tester', slug: demoSlugForKey(k) });
  });

  it('the same Idempotency-Key a second time returns the first demo and makes no second tenant', async () => {
    const k = key();
    const limit = (await demoCount()) + 5;
    const first = await service.createIdempotent({ idempotencyKey: k, maxDemos: limit }, audit);
    const before = await demoCount();

    const second = await service.createIdempotent({ idempotencyKey: k, maxDemos: limit }, audit);

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    if (first.replayed || !second.replayed) return;
    expect(second.tenant.id).toBe(first.credentials.tenantId);
    expect(await demoCount()).toBe(before);
    expect(await tenantsWithSlug(demoSlugForKey(k))).toHaveLength(1);
    // The replay is not a second creation in the audit trail either.
    expect(await auditRows(first.credentials.tenantId, 'demo_tenant.create')).toHaveLength(1);
  });

  it('a replay is answered even when the limit is already reached', async () => {
    const k = key();
    const first = await service.createIdempotent(
      { idempotencyKey: k, maxDemos: (await demoCount()) + 1 },
      audit
    );
    expect(first.replayed).toBe(false);

    const again = await service.createIdempotent(
      { idempotencyKey: k, maxDemos: await demoCount() },
      audit
    );

    expect(again.replayed).toBe(true);
  });

  it('refuses a create at the limit with 409 and writes nothing', async () => {
    const before = await demoCount();
    const k = key();

    await expect(
      service.createIdempotent({ idempotencyKey: k, maxDemos: before }, audit)
    ).rejects.toMatchObject({ status: 409 });

    expect(await demoCount()).toBe(before);
    expect(await tenantsWithSlug(demoSlugForKey(k))).toHaveLength(0);
  });

  it('reset and delete each write an audit row; the delete row outlives the tenant', async () => {
    const created = await service.createIdempotent(
      { idempotencyKey: key(), maxDemos: (await demoCount()) + 5 },
      audit
    );
    if (created.replayed) throw new Error('expected a fresh demo');
    const id = created.credentials.tenantId;

    await service.reset(id, { audit });
    const [reset] = await auditRows(id, 'demo_tenant.reset');
    expect(reset).toMatchObject({ actorType: 'system', actorId: 'internal:demo-admin' });

    await service.remove(id, audit);
    const [deleted] = await auditRows(id, 'demo_tenant.delete');
    expect(deleted).toMatchObject({ actorType: 'system', actorId: 'internal:demo-admin' });
    expect(deleted.tenantId).toBeNull();
    expect((deleted.metadata as any).operator).toBe('tester');
  });

  it('reset and delete of a REAL tenant are refused with 409, touch nothing and audit nothing', async () => {
    const real = await createTenantShell(db, 'real-api', false);
    const rowsOf = async () =>
      (
        (await db.execute(
          sql`select count(*)::int as n from locations where tenant_id = ${real.tenantId}`
        )) as unknown as { rows: Array<{ n: number }> }
      ).rows[0].n;

    await expect(service.reset(real.tenantId, { audit })).rejects.toMatchObject({ status: 409 });
    await expect(service.remove(real.tenantId, audit)).rejects.toMatchObject({ status: 409 });

    const [tenant] = await db
      .select()
      .from(schema.tenants)
      .where(eq(schema.tenants.id, real.tenantId));
    expect(tenant).toBeDefined();
    expect(tenant.isDemo).toBe(false);
    expect(await rowsOf()).toBe(1);
    for (const action of ['demo_tenant.reset', 'demo_tenant.delete']) {
      expect(await auditRows(real.tenantId, action)).toHaveLength(0);
    }
  });

  it('a refused attempt on a real tenant is itself audited: demo_tenant.refused, tenant_id NULL', async () => {
    const real = await createTenantShell(db, 'real-refused', false);
    const unknown = crypto.randomUUID();

    await expect(service.reset(real.tenantId, { audit })).rejects.toMatchObject({ status: 409 });
    await expect(service.remove(real.tenantId, audit)).rejects.toMatchObject({ status: 409 });
    await expect(service.remove(unknown, audit)).rejects.toMatchObject({ status: 404 });

    const rows = await auditRows(real.tenantId, 'demo_tenant.refused');
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.tenantId).toBeNull();
      expect(r.actorId).toBe('internal:demo-admin');
    }
    expect(rows.map((r) => (r.metadata as any).attempted).sort()).toEqual(['delete', 'reset']);
    expect(await auditRows(unknown, 'demo_tenant.refused')).toHaveLength(1);
  });

  it('a slug held by a REAL tenant is a clean 409, never a 500, and the tenant is untouched', async () => {
    const k = key();
    const [real] = await db
      .insert(schema.tenants)
      .values({ name: 'Real', slug: demoSlugForKey(k), isDemo: false })
      .returning();

    await expect(
      service.createIdempotent({ idempotencyKey: k, maxDemos: (await demoCount()) + 5 }, audit)
    ).rejects.toMatchObject({ status: 409 });

    const [after] = await db.select().from(schema.tenants).where(eq(schema.tenants.id, real.id));
    expect(after.isDemo).toBe(false);
    expect(await tenantsWithSlug(demoSlugForKey(k))).toHaveLength(1);
  });

  it('duplicate key, full house and real-tenant reset are refused BEFORE any password hashing', async () => {
    const k = key();
    const first = await service.createIdempotent(
      { idempotencyKey: k, maxDemos: (await demoCount()) + 5 },
      audit
    );
    expect(first.replayed).toBe(false);
    const real = await createTenantShell(db, 'real-prehash', false);
    const saved = process.env.PIN_LOOKUP_KEY;
    // Without the key any hashing throws, so reaching the right answer proves the check came first.
    delete process.env.PIN_LOOKUP_KEY;
    try {
      const again = await service.createIdempotent(
        { idempotencyKey: k, maxDemos: (await demoCount()) + 5 },
        audit
      );
      expect(again.replayed).toBe(true);
      await expect(
        service.createIdempotent({ idempotencyKey: key(), maxDemos: await demoCount() }, audit)
      ).rejects.toMatchObject({ status: 409 });
      await expect(service.reset(real.tenantId, { audit })).rejects.toMatchObject({ status: 409 });
    } finally {
      process.env.PIN_LOOKUP_KEY = saved;
    }
  });

  it('an unknown tenant id is a 404 for reset and delete', async () => {
    const id = '00000000-0000-4000-8000-000000000000';
    await expect(service.reset(id, { audit })).rejects.toMatchObject({ status: 404 });
    await expect(service.remove(id, audit)).rejects.toMatchObject({ status: 404 });
  });

  describe('concurrency (real server)', () => {
    beforeAll(() => requireRealConcurrency());

    it('two simultaneous creates with one key make one demo; the other is the replay', async () => {
      const k = key();
      const limit = (await demoCount()) + 10;

      const results = await Promise.all([
        service.createIdempotent({ idempotencyKey: k, maxDemos: limit }, audit),
        service.createIdempotent({ idempotencyKey: k, maxDemos: limit }, audit),
      ]);

      expect(results.filter((r) => r.replayed)).toHaveLength(1);
      expect(await tenantsWithSlug(demoSlugForKey(k))).toHaveLength(1);
    });

    it('a create stuck behind the create lock answers 503 after ~3 s instead of waiting forever', async () => {
      let release!: () => void;
      const hold = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const gotLock = new Promise<void>((r) => (locked = r));
      const holder = db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(7101, hashtext('demo-tenant:create'))`);
        locked();
        await hold;
      });
      await gotLock;
      try {
        const started = Date.now();
        await expect(
          service.createIdempotent(
            { idempotencyKey: key(), maxDemos: (await demoCount()) + 5 },
            audit
          )
        ).rejects.toMatchObject({ status: 503 });
        expect(Date.now() - started).toBeLessThan(10_000);
      } finally {
        release();
        await holder;
      }
    }, 20_000);

    it('two simultaneous creates with different keys cannot both pass a limit of one more', async () => {
      const limit = (await demoCount()) + 1;
      const before = await demoCount();

      const settled = await Promise.allSettled([
        service.createIdempotent({ idempotencyKey: key(), maxDemos: limit }, audit),
        service.createIdempotent({ idempotencyKey: key(), maxDemos: limit }, audit),
      ]);

      expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
      const rejected = settled.find((s) => s.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason).toMatchObject({ status: 409 });
      expect(await demoCount()).toBe(before + 1);
    });
  });
});
