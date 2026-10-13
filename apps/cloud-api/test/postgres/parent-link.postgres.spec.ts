import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { roleSpecs } from '../../src/database/seed-role-specs';
import {
  ParentLinkClient,
  type LicenceVerdict,
  type ParentChange,
  type ParentClientInfo,
} from '../../src/modules/parent-link/parent-link.client';
import {
  ParentRequestError,
  ParentUnavailableError,
} from '../../src/modules/parent-link/parent-link.errors';
import { TenantProvisioningService } from '../../src/modules/parent-link/tenant-provisioning.service';
import { ParentSyncService } from '../../src/modules/parent-link/parent-sync.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real SQL on purpose: the guarantees under test are "INSERT ... ON CONFLICT (id) DO NOTHING
 * creates the restaurant exactly once", "the cursor never passes a failed row" and "an
 * unreachable parent leaves the stored licence untouched". A hand-rolled fake DB would only
 * prove what it was taught to evaluate.
 */

const ACTIVE: LicenceVerdict = {
  status: 'active',
  subscriptionStatus: 'active',
  modules: ['orders', 'payments'],
  limits: { locations: 2 },
  currentPeriodEnd: '2026-12-01T00:00:00.000Z',
  graceUntil: '2026-12-08T00:00:00.000Z',
};

class FakeParent extends ParentLinkClient {
  feed: ParentChange[] = [];
  clients = new Map<string, ParentClientInfo>();
  verdicts = new Map<string, LicenceVerdict | Error>();
  getClientFails = new Set<string>();
  getClientCalls = 0;

  async changes(since: number) {
    const rows = this.feed.filter((c) => c.seq > since).sort((a, b) => a.seq - b.seq);
    return { changes: rows, nextSince: rows.length ? rows[rows.length - 1].seq : since };
  }
  async checkLicence(clientId: string): Promise<LicenceVerdict> {
    const v = this.verdicts.get(clientId) ?? ACTIVE;
    if (v instanceof Error) throw v;
    return v;
  }
  async getClient(clientId: string): Promise<ParentClientInfo> {
    this.getClientCalls++;
    if (this.getClientFails.has(clientId)) throw new ParentUnavailableError('mreža pala');
    const c = this.clients.get(clientId);
    if (!c) throw new ParentRequestError('client_not_found', 404, 'nema klijenta');
    return c;
  }
  async requestInstallation(): Promise<never> {
    throw new Error('not used in this task');
  }
  async getOwnerInvite(): Promise<never> {
    throw new Error('provisioning must not read the invite (Task 9 does, at activation)');
  }
  async claimOwnerInvite(): Promise<never> {
    throw new Error('not used in this task');
  }
}

describe('Parent link: provisioning and feed sync (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let parent: FakeParent;
  let sync: ParentSyncService;
  let provisioning: TenantProvisioningService;

  const newClient = (name = 'Kafana Test') => {
    const id = randomUUID();
    parent.clients.set(id, {
      id,
      name,
      legalName: `${name} d.o.o.`,
      pib: '123456789',
      email: 'vlasnik@example.rs',
      address: 'Terazije 23, Beograd',
      status: 'active',
    });
    return { clientId: id, subscriptionId: randomUUID() };
  };
  const cursor = async () =>
    (
      await db
        .select()
        .from(schema.parentFeedCursor)
        .where(eq(schema.parentFeedCursor.product, 'pos'))
    )[0]?.since;
  const tenantRows = (id: string) =>
    db.select().from(schema.tenants).where(eq(schema.tenants.id, id));
  const stateOf = async (id: string) =>
    (
      await db
        .select()
        .from(schema.tenantLicenceState)
        .where(eq(schema.tenantLicenceState.tenantId, id))
    )[0];

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });
  beforeEach(async () => {
    parent = new FakeParent();
    provisioning = new TenantProvisioningService(db as any, parent);
    sync = new ParentSyncService(db as any, parent, provisioning);
    await db.delete(schema.parentFeedCursor);
  });

  it('a "created" row makes a restaurant whose id is the client id, with roles, legal entity and licence', async () => {
    const { clientId, subscriptionId } = newClient();
    parent.feed = [{ seq: 1, kind: 'created', clientId, subscriptionId }];

    await sync.syncFeed();

    const [tenant] = await tenantRows(clientId);
    expect(tenant.name).toBe('Kafana Test');
    expect(tenant.slug).toMatch(/^kafana-test-/);
    expect(tenant.status).toBe('active');

    const roles = await db.select().from(schema.roles).where(eq(schema.roles.tenantId, clientId));
    expect(roles.map((r) => r.name).sort()).toEqual(roleSpecs.map((r) => r.name).sort());
    const cashier = roles.find((r) => r.name === 'Kasir')!;
    const grants = await db
      .select()
      .from(schema.rolePermissions)
      .where(eq(schema.rolePermissions.roleId, cashier.id));
    expect(grants.length).toBe(roleSpecs.find((r) => r.key === 'cashier')!.perms.length);

    const entities = await db
      .select()
      .from(schema.legalEntities)
      .where(eq(schema.legalEntities.tenantId, clientId));
    expect(entities).toHaveLength(1);
    expect(entities[0]).toMatchObject({
      name: 'Kafana Test d.o.o.',
      taxId: '123456789',
      isDefault: true,
    });

    const state = await stateOf(clientId);
    expect(state.subscriptionId).toBe(subscriptionId);
    expect(state.status).toBe('active');
    expect(state.modules).toEqual(['orders', 'payments']);
    expect(state.checkedAt).not.toBeNull();
    expect(await cursor()).toBe(1);
  });

  it('seeing the same "created" row twice (worker restarted mid-batch) still makes exactly one restaurant', async () => {
    const { clientId, subscriptionId } = newClient();
    parent.feed = [{ seq: 1, kind: 'created', clientId, subscriptionId }];

    await sync.syncFeed();
    // Simulate the restart: the cursor write was lost, so the same row is read again.
    await db.delete(schema.parentFeedCursor);
    await sync.syncFeed();
    // And the direct form, as two racing workers would call it.
    const results = await Promise.all([
      provisioning.provision(clientId, subscriptionId),
      provisioning.provision(clientId, subscriptionId),
    ]);

    expect(results).toEqual(['exists', 'exists']);
    expect(await tenantRows(clientId)).toHaveLength(1);
    expect(
      await db
        .select()
        .from(schema.legalEntities)
        .where(eq(schema.legalEntities.tenantId, clientId))
    ).toHaveLength(1);
    expect(
      await db.select().from(schema.roles).where(eq(schema.roles.tenantId, clientId))
    ).toHaveLength(roleSpecs.length);
    expect(
      await db
        .select()
        .from(schema.tenantLicenceState)
        .where(eq(schema.tenantLicenceState.tenantId, clientId))
    ).toHaveLength(1);
  });

  it('provision reports "created" the first time and never reads an owner invite', async () => {
    const { clientId, subscriptionId } = newClient();
    expect(await provisioning.provision(clientId, subscriptionId)).toBe('created');
    // FakeParent.getOwnerInvite throws if touched, so reaching here proves it was not.
  });

  it('a failure on the second row does not move the cursor past it, and the next run resumes there', async () => {
    const a = newClient('Prvi');
    const b = newClient('Drugi');
    parent.feed = [
      { seq: 5, kind: 'created', clientId: a.clientId, subscriptionId: a.subscriptionId },
      { seq: 6, kind: 'created', clientId: b.clientId, subscriptionId: b.subscriptionId },
    ];
    parent.getClientFails.add(b.clientId);

    await expect(sync.syncFeed()).rejects.toBeInstanceOf(ParentUnavailableError);

    expect(await cursor()).toBe(5);
    expect(await tenantRows(a.clientId)).toHaveLength(1);
    expect(await tenantRows(b.clientId)).toHaveLength(0);

    parent.getClientFails.clear();
    await sync.syncFeed();
    expect(await cursor()).toBe(6);
    expect(await tenantRows(b.clientId)).toHaveLength(1);
  });

  it('a "cancelled" row stores the parent verdict "none" with no modules', async () => {
    const { clientId, subscriptionId } = newClient();
    parent.feed = [{ seq: 1, kind: 'created', clientId, subscriptionId }];
    await sync.syncFeed();
    expect((await stateOf(clientId)).status).toBe('active');

    parent.verdicts.set(clientId, { status: 'none', modules: [], limits: {} } as LicenceVerdict);
    parent.feed.push({ seq: 2, kind: 'cancelled', clientId, subscriptionId });
    await sync.syncFeed();

    const state = await stateOf(clientId);
    expect(state.status).toBe('none');
    expect(state.modules).toEqual([]);
    expect(state.subscriptionId).toBe(subscriptionId);
    expect(await cursor()).toBe(2);
  });

  it('an unreachable parent leaves the stored licence exactly as it was and fails the row', async () => {
    const { clientId, subscriptionId } = newClient();
    parent.feed = [{ seq: 1, kind: 'created', clientId, subscriptionId }];
    await sync.syncFeed();
    const before = await stateOf(clientId);

    parent.verdicts.set(clientId, new ParentUnavailableError('Centralni admin ne odgovara'));
    await expect(sync.refreshLicence(clientId)).rejects.toBeInstanceOf(ParentUnavailableError);

    // A "cancelled" row hitting the same outage must not move the cursor either.
    parent.feed.push({ seq: 2, kind: 'cancelled', clientId, subscriptionId });
    await expect(sync.syncFeed()).rejects.toBeInstanceOf(ParentUnavailableError);
    expect(await cursor()).toBe(1);

    expect(await stateOf(clientId)).toEqual(before);
  });

  it('the hourly sweep refreshes every known tenant and stops on an outage', async () => {
    const a = newClient();
    const b = newClient();
    parent.feed = [
      { seq: 1, kind: 'created', clientId: a.clientId, subscriptionId: a.subscriptionId },
      { seq: 2, kind: 'created', clientId: b.clientId, subscriptionId: b.subscriptionId },
    ];
    await sync.syncFeed();
    const expiredVerdict = {
      status: 'expired',
      modules: [],
      limits: {},
      currentPeriodEnd: '2026-01-01T00:00:00.000Z',
      graceUntil: '2026-01-08T00:00:00.000Z',
    } as LicenceVerdict;
    parent.verdicts.set(a.clientId, expiredVerdict);

    const out = await sync.refreshAllLicences();
    expect(out.refreshed).toBeGreaterThanOrEqual(2);
    expect((await stateOf(a.clientId)).status).toBe('expired');

    parent.verdicts.set(a.clientId, new ParentUnavailableError('pao'));
    parent.verdicts.set(b.clientId, new ParentUnavailableError('pao'));
    await expect(sync.refreshAllLicences()).rejects.toBeInstanceOf(ParentUnavailableError);
    expect((await stateOf(a.clientId)).status).toBe('expired');
  });

  it('migration 0037 tables exist with a tenant FK (deleting a tenant removes its licence row)', async () => {
    const { clientId, subscriptionId } = newClient();
    await provisioning.provision(clientId, subscriptionId);
    expect(await stateOf(clientId)).toBeDefined();
    await db.delete(schema.tenants).where(and(eq(schema.tenants.id, clientId)));
    expect(await stateOf(clientId)).toBeUndefined();
  });
});
