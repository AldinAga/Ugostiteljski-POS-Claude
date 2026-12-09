import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { TenantModuleService } from '../../src/modules/tenant/tenant-module.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real SQL on purpose: "the list shows only my tenant's settings" and "the module audit never
 * returns another tenant's rows" are WHERE predicates, which a hand-rolled fake DB does not
 * evaluate. Both tenants use the SAME module key so a missing tenant predicate leaks visibly.
 */
describe('GET /modules + module audit (Postgres, two tenants)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: TenantModuleService;

  interface T {
    tenantId: string;
    locA: string;
    locB: string;
  }

  async function makeTenant(label: string): Promise<T> {
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, ${label}, ${label + '-' + tenantId})`
    );
    const le: any = await db.execute(
      sql`insert into legal_entities (tenant_id, name, address, is_default)
          values (${tenantId}, ${label}, '{}'::jsonb, true) returning id`
    );
    const ids: string[] = [];
    for (const code of ['L1', 'L2']) {
      const id = randomUUID();
      await db.execute(
        sql`insert into locations (id, tenant_id, legal_entity_id, name, code)
            values (${id}, ${tenantId}, ${le.rows[0].id}, ${label + code}, ${code})`
      );
      ids.push(id);
    }
    return { tenantId, locA: ids[0], locB: ids[1] };
  }

  async function disableLocally(t: T, moduleKey: string, reason: string) {
    await service.setLocalDisable(t.tenantId, moduleKey as any, {
      enabled: false,
      setBy: 'emp-' + t.tenantId.slice(0, 4),
      reason,
    });
  }

  async function audit(t: T, after: Record<string, unknown>) {
    await db.insert(schema.auditLogs).values({
      tenantId: t.tenantId,
      actorType: 'employee',
      actorId: 'emp',
      action: 'modules.local_toggle',
      resourceType: 'modules',
      after,
    } as any);
  }

  const LICENCE = {
    state: 'VALID',
    modules: new Set(['tenancy', 'identity', 'catalog', 'orders', 'inventory']),
  };

  let a: T;
  let b: T;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new TenantModuleService(db as any);
    a = await makeTenant('Alfa');
    b = await makeTenant('Beta');

    // Tenant A switched inventory off; tenant B did not touch it.
    await disableLocally(a, 'inventory', 'alfa-reason');
    // Tenant B switched catalog off (A did not), and one location of B opted out of orders.
    await disableLocally(b, 'catalog', 'beta-reason');
    await db.insert(schema.locationModuleSettings).values({
      tenantId: b.tenantId,
      locationId: b.locA,
      moduleKey: 'orders',
      enabled: false,
      setBy: 'emp',
    } as any);

    await audit(a, { moduleKey: 'inventory', enabled: false, tenantId: a.tenantId });
    await audit(a, { moduleKey: 'catalog', enabled: true, tenantId: a.tenantId });
    await audit(b, { moduleKey: 'inventory', enabled: false, tenantId: b.tenantId });
    // Same module key, same resource type, but not a module audit row at all.
    await db.insert(schema.auditLogs).values({
      tenantId: a.tenantId,
      actorType: 'employee',
      action: 'other',
      resourceType: 'orders',
      after: { moduleKey: 'inventory' },
    } as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  const byKey = (rows: any[], key: string) => rows.find((r) => r.key === key);

  it('list returns only the caller tenant settings', async () => {
    const listA = await service.listModules(a.tenantId, LICENCE);
    const listB = await service.listModules(b.tenantId, LICENCE);

    const invA = byKey(listA, 'inventory');
    expect(invA.localEnabled).toBe(false);
    expect(invA.localReason).toBe('alfa-reason');
    expect(invA.effectiveState).toBe('disabled');
    expect(invA.effectiveReason).toBe('disabled_by_tenant');
    expect(invA.lastChangedSource).toBe('tenant_admin');
    expect(invA.lastChangedAt).toBeInstanceOf(Date);

    // Tenant B never touched inventory: tenant A's row must not show through.
    const invB = byKey(listB, 'inventory');
    expect(invB.localEnabled).toBeNull();
    // Disabled only because B's own catalog switch cascades to inventory, not because of A's row.
    expect(invB.effectiveReason).toBe('dependency_disabled_by_tenant');
    expect(invB.lastChangedAt).toBeNull();

    expect(byKey(listA, 'catalog').localEnabled).toBeNull();
    expect(byKey(listB, 'catalog').localReason).toBe('beta-reason');
  });

  it('applies licence lock, dependencies and per-location disables', async () => {
    const listB = await service.listModules(b.tenantId, LICENCE);

    // orders depends on catalog, which B switched off.
    const orders = byKey(listB, 'orders');
    expect(orders.dependenciesSatisfied).toBe(false);
    expect(orders.effectiveReason).toBe('dependency_disabled_by_tenant');
    expect(orders.activeLocationIds).toEqual([]);

    // payments is not on the licence; orders (its dependency) is.
    const payments = byKey(listB, 'payments');
    expect(payments.entitlement.allowed).toBe(false);
    expect(payments.centralLock).toEqual({
      locked: true,
      reason: 'not_in_licence',
      dependency: null,
    });

    // Tenant A has no location opt-outs: every location is active.
    const listA = await service.listModules(a.tenantId, LICENCE);
    expect(byKey(listA, 'orders').activeLocationIds.sort()).toEqual([a.locA, a.locB].sort());
    expect(byKey(listA, 'tenancy').activeLocationIds.sort()).toEqual([a.locA, a.locB].sort());
    // B's location row belongs to B and must not appear for A, nor leak B's location ids.
    expect(JSON.stringify(listA)).not.toContain(b.locA);
  });

  it('location disable removes only that location (catalog back on for B)', async () => {
    const c = await makeTenant('Gama');
    await db.insert(schema.locationModuleSettings).values({
      tenantId: c.tenantId,
      locationId: c.locA,
      moduleKey: 'orders',
      enabled: false,
      setBy: 'emp',
    } as any);
    const orders = byKey(await service.listModules(c.tenantId, LICENCE), 'orders');
    expect(orders.effectiveState).toBe('enabled');
    expect(orders.activeLocationIds).toEqual([c.locB]);
  });

  it('module audit returns only the caller tenant rows for that module', async () => {
    const resA = await service.listAudit(a.tenantId, 'inventory', { limit: 50, offset: 0 });
    expect(resA.total).toBe(1);
    expect(resA.data).toHaveLength(1);
    expect(resA.data[0].tenantId).toBe(a.tenantId);
    expect(resA.data[0].after.moduleKey).toBe('inventory');

    const resB = await service.listAudit(b.tenantId, 'inventory', { limit: 50, offset: 0 });
    expect(resB.data.map((r: any) => r.tenantId)).toEqual([b.tenantId]);

    // Module filter: A's catalog row is not in the inventory audit and vice versa.
    const catA = await service.listAudit(a.tenantId, 'catalog', { limit: 50, offset: 0 });
    expect(catA.data).toHaveLength(1);
    expect(catA.data[0].after.moduleKey).toBe('catalog');
  });
});
