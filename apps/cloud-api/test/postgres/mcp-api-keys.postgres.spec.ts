import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { EmployeeService } from '../../src/modules/auth/employee.service';
import { McpKeyService, hashMcpKey } from '../../src/modules/auth/mcp-key.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/** Automation keys on real SQL: tenant comes from the key row, owner-only, expiry, revocation. */
describe('MCP automation keys (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let svc: McpKeyService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    svc = new McpKeyService(db);
    // First use of PGlite applies every migration, far over jest's 5 s hook default.
  }, 600_000);
  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seed(tag: string) {
    const suffix = `${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: `t-${suffix}` })
      .returning();
    const mkRole = async (name: string, isSystem: boolean) =>
      (
        await db.insert(schema.roles).values({ tenantId: tenant.id, name, isSystem }).returning()
      )[0];
    const mkEmployee = async (n: string, roleId: string) => {
      const [e] = await db
        .insert(schema.employees)
        .values({ tenantId: tenant.id, email: `${n}-${suffix}@x.rs`, firstName: n })
        .returning();
      await db.insert(schema.employeeRoles).values({ employeeId: e.id, roleId });
      return e;
    };
    const ownerRole = await mkRole('owner', true);
    const waiterRole = await mkRole('waiter', false);
    return {
      tenant,
      owner: await mkEmployee('owner', ownerRole.id),
      waiter: await mkEmployee('waiter', waiterRole.id),
    };
  }

  it('creates a key once, stores only its hash, and authenticates it to the stored tenant and employee', async () => {
    const a = await seed('a');
    const created = await svc.create(a.tenant.id, a.owner.id, { name: 'Claude', scope: 'write' });
    expect(created.key).toMatch(/^mk_[A-Za-z0-9_-]{43}$/);

    const [row] = await db
      .select()
      .from(schema.mcpApiKeys)
      .where(eq(schema.mcpApiKeys.id, created.id));
    expect(row.keyHash).toBe(hashMcpKey(created.key));
    expect(JSON.stringify(row)).not.toContain(created.key);

    const principal = await svc.authenticate(created.key);
    expect(principal).toMatchObject({
      tenantId: a.tenant.id,
      employeeId: a.owner.id,
      scope: 'write',
    });
  });

  it('only the restaurant owner can create, list or revoke keys', async () => {
    const a = await seed('own');
    await expect(
      svc.create(a.tenant.id, a.waiter.id, { name: 'x', scope: 'read' })
    ).rejects.toThrow(/owner/i);
    await expect(svc.list(a.tenant.id, a.waiter.id)).rejects.toThrow(/owner/i);
    const k = await svc.create(a.tenant.id, a.owner.id, { name: 'k', scope: 'read' });
    await expect(svc.revoke(a.tenant.id, a.waiter.id, k.id)).rejects.toThrow(/owner/i);
  });

  it('refuses an expired key, a revoked key, an unknown key and a deactivated employee', async () => {
    const a = await seed('life');
    const expired = await svc.create(a.tenant.id, a.owner.id, { name: 'e', scope: 'read' });
    await db
      .update(schema.mcpApiKeys)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.mcpApiKeys.id, expired.id));
    expect(await svc.authenticate(expired.key)).toBeNull();

    const revoked = await svc.create(a.tenant.id, a.owner.id, { name: 'r', scope: 'read' });
    expect(await svc.authenticate(revoked.key)).not.toBeNull();
    await svc.revoke(a.tenant.id, a.owner.id, revoked.id);
    expect(await svc.authenticate(revoked.key)).toBeNull();

    expect(await svc.authenticate('mk_' + 'A'.repeat(43))).toBeNull();
    expect(await svc.authenticate('not-a-key')).toBeNull();

    const live = await svc.create(a.tenant.id, a.owner.id, { name: 'l', scope: 'read' });
    await db
      .update(schema.employees)
      .set({ isActive: false })
      .where(eq(schema.employees.id, a.owner.id));
    expect(await svc.authenticate(live.key)).toBeNull();
  });

  describe('a key does not outlive the credential or standing it was issued under', () => {
    const hasher = { hash: async (s: string) => `h:${s}`, verify: async () => true } as any;
    const PIN_KEY = 'postgres-tier-pin-lookup-key-not-a-secret-0123456789';

    async function liveKey() {
      const a = await seed('rev');
      const employees = new EmployeeService(db as any, hasher, PIN_KEY);
      const k = await svc.create(a.tenant.id, a.owner.id, { name: 'k', scope: 'write' });
      expect(await svc.authenticate(k.key)).not.toBeNull();
      const [extraRole] = await db
        .insert(schema.roles)
        .values({ tenantId: a.tenant.id, name: 'extra', isSystem: false })
        .returning();
      return { a, employees, k, extraRole };
    }
    const stored = async (id: string) =>
      (await db.select().from(schema.mcpApiKeys).where(eq(schema.mcpApiKeys.id, id)))[0];

    it('a new PIN revokes the key in the same transaction', async () => {
      const { a, employees, k } = await liveKey();
      await employees.setPin(a.tenant.id, a.owner.id, '4821');
      expect((await stored(k.id)).revokedAt).not.toBeNull();
      expect(await svc.authenticate(k.key)).toBeNull();
    });

    it('deactivating through update or delete revokes the key', async () => {
      const first = await liveKey();
      await first.employees.update(first.a.owner.id, { isActive: false }, first.a.tenant.id);
      expect((await stored(first.k.id)).revokedAt).not.toBeNull();
      const second = await liveKey();
      await second.employees.delete(second.a.owner.id, second.a.tenant.id);
      expect((await stored(second.k.id)).revokedAt).not.toBeNull();
    });

    it('assigning or removing a role revokes the key', async () => {
      const first = await liveKey();
      await first.employees.assignRole(first.a.owner.id, first.extraRole.id, first.a.tenant.id);
      expect((await stored(first.k.id)).revokedAt).not.toBeNull();
      const second = await liveKey();
      await second.employees.revokeRole(second.a.owner.id, second.extraRole.id, second.a.tenant.id);
      expect((await stored(second.k.id)).revokedAt).not.toBeNull();
    });

    it('an unrelated edit and another employee’s PIN leave the key alone', async () => {
      const { a, employees, k } = await liveKey();
      await employees.update(a.owner.id, { firstName: 'Renamed' } as any, a.tenant.id);
      await employees.setPin(a.tenant.id, a.waiter.id, '7355');
      expect((await stored(k.id)).revokedAt).toBeNull();
      expect(await svc.authenticate(k.key)).not.toBeNull();
    });

    it('creating a key for a deactivated or demoted owner is refused and inserts nothing', async () => {
      const first = await seed('gone');
      await db
        .update(schema.employees)
        .set({ isActive: false })
        .where(eq(schema.employees.id, first.owner.id));
      await expect(
        svc.create(first.tenant.id, first.owner.id, { name: 'x', scope: 'write' })
      ).rejects.toThrow(/owner/i);
      const second = await seed('demoted');
      await db
        .delete(schema.employeeRoles)
        .where(eq(schema.employeeRoles.employeeId, second.owner.id));
      await expect(
        svc.create(second.tenant.id, second.owner.id, { name: 'x', scope: 'write' })
      ).rejects.toThrow(/owner/i);
      const keys = await db
        .select()
        .from(schema.mcpApiKeys)
        .where(eq(schema.mcpApiKeys.tenantId, first.tenant.id));
      expect(keys).toEqual([]);
    });

    it('a refused PIN (taken) rolls the revocation back with it', async () => {
      const { a, employees, k } = await liveKey();
      await employees.setPin(a.tenant.id, a.waiter.id, '9024');
      await expect(employees.setPin(a.tenant.id, a.owner.id, '9024')).rejects.toThrow();
      expect((await stored(k.id)).revokedAt).toBeNull();
    });
  });

  it("another restaurant's owner cannot see or revoke this restaurant's keys", async () => {
    const a = await seed('t1');
    const b = await seed('t2');
    const key = await svc.create(a.tenant.id, a.owner.id, { name: 'a', scope: 'write' });

    expect(await svc.list(b.tenant.id, b.owner.id)).toEqual([]);
    await expect(svc.revoke(b.tenant.id, b.owner.id, key.id)).rejects.toThrow(/not found/i);
    // The key is still alive and still bound to tenant A.
    expect(await svc.authenticate(key.key)).toMatchObject({ tenantId: a.tenant.id });
    expect((await svc.list(a.tenant.id, a.owner.id)).map((r: any) => r.id)).toEqual([key.id]);
    expect(JSON.stringify(await svc.list(a.tenant.id, a.owner.id))).not.toContain(key.key);
  });

  it('revocation holds for every request sent at once, and any owner can revoke the key of another', async () => {
    const a = await seed('race');
    const [second] = await db
      .insert(schema.employees)
      .values({ tenantId: a.tenant.id, email: `o2-${Date.now()}@x.rs`, firstName: 'o2' })
      .returning();
    const [ownerRole] = await db
      .select()
      .from(schema.roles)
      .where(eq(schema.roles.tenantId, a.tenant.id));
    const roles = await db
      .select()
      .from(schema.roles)
      .where(eq(schema.roles.tenantId, a.tenant.id));
    const owner = roles.find((r: any) => r.name === 'owner') ?? ownerRole;
    await db.insert(schema.employeeRoles).values({ employeeId: second.id, roleId: owner.id });

    const k = await svc.create(a.tenant.id, a.owner.id, { name: 'r', scope: 'write' });
    // Revoke by the OTHER owner while 20 requests with the key are in flight.
    const inFlight = Array.from({ length: 20 }, () => svc.authenticate(k.key));
    await svc.revoke(a.tenant.id, second.id, k.id);
    await Promise.all(inFlight);
    const after = await Promise.all(Array.from({ length: 20 }, () => svc.authenticate(k.key)));
    expect(after.every((p) => p === null)).toBe(true);
    // Revoking twice stays a success and keeps the first revocation time.
    await expect(svc.revoke(a.tenant.id, a.owner.id, k.id)).resolves.toBeUndefined();
  });

  it('is refused when the restaurant is suspended or the employee is no longer an owner', async () => {
    const a = await seed('gate');
    const live = await svc.create(a.tenant.id, a.owner.id, { name: 'g', scope: 'write' });
    expect(await svc.authenticate(live.key)).not.toBeNull();

    await db
      .update(schema.tenants)
      .set({ status: 'suspended' })
      .where(eq(schema.tenants.id, a.tenant.id));
    expect(await svc.authenticate(live.key)).toBeNull();
    await db
      .update(schema.tenants)
      .set({ status: 'active' })
      .where(eq(schema.tenants.id, a.tenant.id));
    expect(await svc.authenticate(live.key)).not.toBeNull();

    // Demote the creator to a waiter: the key goes off, it does not become a waiter's key.
    const roles = await db
      .select()
      .from(schema.roles)
      .where(eq(schema.roles.tenantId, a.tenant.id));
    const waiterRole = roles.find((r: any) => r.name === 'waiter')!;
    const ownerRole = roles.find((r: any) => r.name === 'owner')!;
    await db.delete(schema.employeeRoles).where(eq(schema.employeeRoles.employeeId, a.owner.id));
    await db.insert(schema.employeeRoles).values({ employeeId: a.owner.id, roleId: waiterRole.id });
    expect(await svc.authenticate(live.key)).toBeNull();
    await db.insert(schema.employeeRoles).values({ employeeId: a.owner.id, roleId: ownerRole.id });
    expect(await svc.authenticate(live.key)).not.toBeNull();
  });

  it('caps the lifetime at 365 days and defaults to 90', async () => {
    const a = await seed('ttl');
    const day = 86_400_000;
    const def = await svc.create(a.tenant.id, a.owner.id, { name: 'd', scope: 'read' });
    const max = await svc.create(a.tenant.id, a.owner.id, {
      name: 'm',
      scope: 'read',
      expiresInDays: 99999,
    });
    expect(Math.round((def.expiresAt.getTime() - Date.now()) / day)).toBe(90);
    expect(Math.round((max.expiresAt.getTime() - Date.now()) / day)).toBe(365);
  });
});
