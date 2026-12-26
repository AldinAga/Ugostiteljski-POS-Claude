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

  /** A fresh session by default: issued a minute after any seed write, so it never predates one. */
  const freshIat = () => Math.floor(Date.now() / 1000) + 60;
  const createKey = (
    tenantId: string,
    employeeId: string,
    input: { name: string; scope: 'read' | 'write'; expiresInDays?: number },
    tokenIssuedAt: number | undefined = freshIat()
  ) => svc.create(tenantId, employeeId, input, { tokenIssuedAt });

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
    const created = await createKey(a.tenant.id, a.owner.id, { name: 'Claude', scope: 'write' });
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
    await expect(createKey(a.tenant.id, a.waiter.id, { name: 'x', scope: 'read' })).rejects.toThrow(
      /owner/i
    );
    await expect(svc.list(a.tenant.id, a.waiter.id)).rejects.toThrow(/owner/i);
    const k = await createKey(a.tenant.id, a.owner.id, { name: 'k', scope: 'read' });
    await expect(svc.revoke(a.tenant.id, a.waiter.id, k.id)).rejects.toThrow(/owner/i);
  });

  it('refuses an expired key, a revoked key, an unknown key and a deactivated employee', async () => {
    const a = await seed('life');
    const expired = await createKey(a.tenant.id, a.owner.id, { name: 'e', scope: 'read' });
    await db
      .update(schema.mcpApiKeys)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.mcpApiKeys.id, expired.id));
    expect(await svc.authenticate(expired.key)).toBeNull();

    const revoked = await createKey(a.tenant.id, a.owner.id, { name: 'r', scope: 'read' });
    expect(await svc.authenticate(revoked.key)).not.toBeNull();
    await svc.revoke(a.tenant.id, a.owner.id, revoked.id);
    expect(await svc.authenticate(revoked.key)).toBeNull();

    expect(await svc.authenticate('mk_' + 'A'.repeat(43))).toBeNull();
    expect(await svc.authenticate('not-a-key')).toBeNull();

    const live = await createKey(a.tenant.id, a.owner.id, { name: 'l', scope: 'read' });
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
      const k = await createKey(a.tenant.id, a.owner.id, { name: 'k', scope: 'write' });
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
      // Removing a role the employee never held changes nothing, so give them it first (directly,
      // which leaves the key alone) and then take it away.
      await db
        .insert(schema.employeeRoles)
        .values({ employeeId: second.a.owner.id, roleId: second.extraRole.id });
      expect((await stored(second.k.id)).revokedAt).toBeNull();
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
        createKey(first.tenant.id, first.owner.id, { name: 'x', scope: 'write' })
      ).rejects.toThrow(/owner/i);
      const second = await seed('demoted');
      await db
        .delete(schema.employeeRoles)
        .where(eq(schema.employeeRoles.employeeId, second.owner.id));
      await expect(
        createKey(second.tenant.id, second.owner.id, { name: 'x', scope: 'write' })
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
      // The revocation runs before the PIN write, so the key is already revoked inside the
      // transaction when the unique index refuses the PIN. Without the transaction (or if the
      // rollback failed) the key would stay revoked and this test fails.
      await expect(employees.setPin(a.tenant.id, a.owner.id, '9024')).rejects.toThrow(/PIN/);
      expect((await stored(k.id)).revokedAt).toBeNull();
      expect(await svc.authenticate(k.key)).not.toBeNull();
    });

    describe('a session older than the last change to the account cannot create a key', () => {
      const secondsAgo = (n: number) => Math.floor(Date.now() / 1000) - n;
      const input = { name: 'n', scope: 'write' as const };
      /** Puts the account's last credential change an hour back, so a 10-minute-old session postdates it. */
      const ageAccount = (employeeId: string) =>
        db
          .update(schema.employees)
          .set({ credentialsChangedAt: new Date(Date.now() - 3_600_000) })
          .where(eq(schema.employees.id, employeeId));
      const tenKeyAttempt = (a: { tenant: { id: string }; owner: { id: string } }) =>
        createKey(a.tenant.id, a.owner.id, input, secondsAgo(600));

      // Each case first proves the 10-minute-old session is ACCEPTED (so the refusal that follows
      // can only come from the change), then makes the change, then expects the refusal.
      it('refuses a token issued before a PIN change, accepts one issued after', async () => {
        const a = await seed('age-pin');
        const employees = new EmployeeService(db as any, hasher, PIN_KEY);
        await ageAccount(a.owner.id);
        expect(await tenKeyAttempt(a)).toHaveProperty('key');
        await employees.setPin(a.tenant.id, a.owner.id, '5139');
        await expect(tenKeyAttempt(a)).rejects.toThrow(/sign in again/i);
        expect(await createKey(a.tenant.id, a.owner.id, input)).toHaveProperty('key');
      });

      it('refuses a token issued before a role is assigned', async () => {
        const a = await seed('age-role');
        const employees = new EmployeeService(db as any, hasher, PIN_KEY);
        const [extra] = await db
          .insert(schema.roles)
          .values({ tenantId: a.tenant.id, name: 'extra', isSystem: false })
          .returning();
        await ageAccount(a.owner.id);
        expect(await tenKeyAttempt(a)).toHaveProperty('key');
        await employees.assignRole(a.owner.id, extra.id, a.tenant.id);
        await expect(tenKeyAttempt(a)).rejects.toThrow(/sign in again/i);
      });

      it('refuses a token issued before a role is removed', async () => {
        const a = await seed('age-unrole');
        const employees = new EmployeeService(db as any, hasher, PIN_KEY);
        const [extra] = await db
          .insert(schema.roles)
          .values({ tenantId: a.tenant.id, name: 'extra', isSystem: false })
          .returning();
        await db.insert(schema.employeeRoles).values({ employeeId: a.owner.id, roleId: extra.id });
        await ageAccount(a.owner.id);
        expect(await tenKeyAttempt(a)).toHaveProperty('key');
        await employees.revokeRole(a.owner.id, extra.id, a.tenant.id);
        await expect(tenKeyAttempt(a)).rejects.toThrow(/sign in again/i);
      });

      it('refuses a token issued in the same second as the change (key creation is stricter than the guard)', async () => {
        const a = await seed('age-same-second');
        const nowSecond = Math.floor(Date.now() / 1000);
        await db
          .update(schema.employees)
          .set({ credentialsChangedAt: new Date(nowSecond * 1000 + 500) })
          .where(eq(schema.employees.id, a.owner.id));
        await expect(createKey(a.tenant.id, a.owner.id, input, nowSecond)).rejects.toThrow(
          /sign in again/i
        );
        expect(await createKey(a.tenant.id, a.owner.id, input, nowSecond + 1)).toHaveProperty(
          'key'
        );
      });

      it('refuses a token that carries no issue time', async () => {
        const a = await seed('age-none');
        await expect(
          svc.create(a.tenant.id, a.owner.id, input, { tokenIssuedAt: undefined })
        ).rejects.toThrow(/sign in again/i);
      });

      it('nothing was inserted by the refused attempts', async () => {
        const a = await seed('age-count');
        // A real change just happened, so the 10-minute-old session below is refused.
        await db
          .update(schema.employees)
          .set({ credentialsChangedAt: new Date() })
          .where(eq(schema.employees.id, a.owner.id));
        await createKey(a.tenant.id, a.owner.id, input, secondsAgo(600)).catch(() => undefined);
        expect(
          await db
            .select()
            .from(schema.mcpApiKeys)
            .where(eq(schema.mcpApiKeys.tenantId, a.tenant.id))
        ).toEqual([]);
      });
    });
  });

  it("another restaurant's owner cannot see or revoke this restaurant's keys", async () => {
    const a = await seed('t1');
    const b = await seed('t2');
    const key = await createKey(a.tenant.id, a.owner.id, { name: 'a', scope: 'write' });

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

    const k = await createKey(a.tenant.id, a.owner.id, { name: 'r', scope: 'write' });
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
    const live = await createKey(a.tenant.id, a.owner.id, { name: 'g', scope: 'write' });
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
    const def = await createKey(a.tenant.id, a.owner.id, { name: 'd', scope: 'read' });
    const max = await createKey(a.tenant.id, a.owner.id, {
      name: 'm',
      scope: 'read',
      expiresInDays: 99999,
    });
    expect(Math.round((def.expiresAt.getTime() - Date.now()) / day)).toBe(90);
    expect(Math.round((max.expiresAt.getTime() - Date.now()) / day)).toBe(365);
  });
});
