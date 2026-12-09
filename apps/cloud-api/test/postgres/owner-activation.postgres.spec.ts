import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { EmployeeService } from '../../src/modules/auth/employee.service';
import { PasswordHasherService } from '../../src/common/security/password-hasher.service';
import {
  ParentLinkClient,
  type OwnerInviteInfo,
} from '../../src/modules/parent-link/parent-link.client';
import {
  ParentRequestError,
  ParentUnavailableError,
} from '../../src/modules/parent-link/parent-link.errors';
import { TenantProvisioningService } from '../../src/modules/parent-link/tenant-provisioning.service';
import {
  MAX_ACTIVATION_CANDIDATES,
  OwnerActivationService,
} from '../../src/modules/auth/owner-activation.service';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real SQL on purpose: "which restaurants still lack an owner", the unique (tenant, e-mail)
 * guard and the one-transaction owner creation are exactly what a hand-rolled fake DB would
 * only pretend to evaluate. The parent is faked, but faithfully where it matters: it holds the
 * invite, compares like the real one (case-insensitive e-mail, fixed code) and lets exactly
 * one claim win.
 */

interface FakeInvite {
  email: string;
  code: string;
  expiresAt: string;
  usedAt: string | null;
}

class FakeParent extends ParentLinkClient {
  invites = new Map<string, FakeInvite>();
  claims: Array<{ subscriptionId: string; code: string; email: string }> = [];
  inviteLookups = 0;
  claimError: Error | null = null;
  lookupError: Error | null = null;
  claimGate: Promise<void> | null = null;
  /** Per-subscription lookup failures. */
  lookupErrors = new Map<string, Error>();
  /** A parent whose claim succeeds without consuming (models a broken single-winner). */
  noConsume = false;

  async changes(): Promise<never> {
    throw new Error('not used');
  }
  async checkLicence(): Promise<never> {
    throw new Error('not used');
  }
  async getClient(): Promise<never> {
    throw new Error('not used');
  }
  async requestInstallation(): Promise<never> {
    throw new Error('not used');
  }
  async getOwnerInvite(subscriptionId: string): Promise<OwnerInviteInfo> {
    this.inviteLookups++;
    if (this.lookupError) throw this.lookupError;
    const perSub = this.lookupErrors.get(subscriptionId);
    if (perSub) throw perSub;
    const inv = this.invites.get(subscriptionId);
    if (!inv) throw new ParentRequestError('invite_not_found', 404);
    return { email: inv.email, expiresAt: inv.expiresAt, usedAt: inv.usedAt };
  }
  async claimOwnerInvite(subscriptionId: string, input: { code: string; email: string }) {
    this.claims.push({ subscriptionId, ...input });
    if (this.claimGate) await this.claimGate;
    if (this.claimError) throw this.claimError;
    const inv = this.invites.get(subscriptionId);
    if (!inv) throw new ParentRequestError('invite_not_found', 404);
    // Single-winner, like the parent's conditional UPDATE: check and consume in one tick.
    if (inv.usedAt) throw new ParentRequestError('invite_used', 409);
    if (inv.code !== input.code || inv.email.toLowerCase() !== input.email.trim().toLowerCase()) {
      throw new ParentRequestError('invite_invalid', 409);
    }
    if (!this.noConsume) inv.usedAt = new Date().toISOString();
  }
}

const CODE = 'ABCD-EFGH-JKLM';
const PASSWORD = 'dovoljno-dugacka-lozinka';

describe('Owner activation (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let parent: FakeParent;
  let service: OwnerActivationService;
  const hasher = new PasswordHasherService();

  /** A provisioned restaurant (via the real provisioning service) with a pending invite. */
  async function restaurant(email = 'Vlasnik@Example.rs') {
    const tenantId = randomUUID();
    const subscriptionId = randomUUID();
    const prov = new TenantProvisioningService(
      db as any,
      {
        getClient: async () => ({
          id: tenantId,
          name: 'Kafana Test',
          legalName: null,
          pib: null,
          email: null,
          address: null,
          status: 'active',
        }),
      } as any
    );
    await prov.provision(tenantId, subscriptionId);
    parent.invites.set(subscriptionId, {
      email,
      code: CODE,
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      usedAt: null,
    });
    return { tenantId, subscriptionId };
  }

  const employeesOf = (tenantId: string) =>
    db.select().from(schema.employees).where(eq(schema.employees.tenantId, tenantId));

  const run = (over: Partial<{ email: string; code: string; password: string }> = {}) =>
    service.activate({ email: 'vlasnik@example.rs', code: CODE, password: PASSWORD, ...over });

  const rejection = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e: any) {
      return { status: e.getStatus?.() as number | undefined, body: e.getResponse?.() };
    }
    throw new Error('expected the activation to be refused');
  };

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });
  beforeEach(() => {
    parent = new FakeParent();
    service = new OwnerActivationService(db as any, hasher, parent, [0, 0, 0]);
  });

  it('a correct code makes the owner: argon2 password, system Owner role, claim sent as typed', async () => {
    const { tenantId, subscriptionId } = await restaurant();

    const owner = await run({ email: '  Vlasnik@EXAMPLE.rs ' });

    expect(owner.tenantId).toBe(tenantId);
    const [emp] = await employeesOf(tenantId);
    expect(emp.id).toBe(owner.id);
    // Stored lower-cased whatever the invite or the typing looked like.
    expect(emp.email).toBe('vlasnik@example.rs');
    const employees = new EmployeeService(
      db as any,
      hasher,
      'postgres-tier-pin-lookup-key-not-a-secret-0123456789'
    );
    for (const typed of ['vlasnik@example.rs', 'VLASNIK@Example.RS']) {
      expect((await employees.verifyPassword(tenantId, typed, PASSWORD))?.id).toBe(owner.id);
    }
    expect(emp.isActive).toBe(true);
    expect(emp.passwordHash).toMatch(/^\$argon2id\$/);
    expect(await hasher.verify(PASSWORD, emp.passwordHash!)).toBe(true);
    const roles = await db
      .select({ name: schema.roles.name, isSystem: schema.roles.isSystem })
      .from(schema.employeeRoles)
      .innerJoin(schema.roles, eq(schema.roles.id, schema.employeeRoles.roleId))
      .where(eq(schema.employeeRoles.employeeId, emp.id));
    expect(roles).toEqual([{ name: 'Owner', isSystem: true }]);
    // The parent normalises and compares; POS must not pre-process what it sends.
    expect(parent.claims).toEqual([{ subscriptionId, code: CODE, email: '  Vlasnik@EXAMPLE.rs ' }]);
  });

  it('a wrong code and an unknown e-mail give the same refusal, and neither makes an owner', async () => {
    const { tenantId } = await restaurant();
    parent.claimError = new ParentRequestError('invite_invalid', 409);

    const wrongCode = await rejection(run({ code: 'NIJE-TACAN-KOD' }));
    parent.claimError = null;
    const claimsBefore = parent.claims.length;
    const wrongEmail = await rejection(run({ email: 'neko-drugi@example.rs' }));

    expect(wrongCode).toEqual(wrongEmail);
    expect(wrongCode.body.code).toBe('invite_invalid');
    // An unknown e-mail never reaches the parent's claim (it would burn someone else's attempts).
    expect(parent.claims.length).toBe(claimsBefore);
    expect(await employeesOf(tenantId)).toHaveLength(0);
  });

  it('refuses a password under 12 characters before the parent is called at all', async () => {
    const { tenantId } = await restaurant();

    const r = await rejection(run({ password: 'kratka-11ch' }));

    expect(r.status).toBe(422);
    expect(r.body.code).toBe('password_too_weak');
    expect(parent.inviteLookups).toBe(0);
    expect(parent.claims).toHaveLength(0);
    expect(await employeesOf(tenantId)).toHaveLength(0);
  });

  it.each([
    ['invite_used', 409],
    ['invite_expired', 409],
    ['invite_locked', 409],
    ['subscription_not_live', 409],
  ])('maps the parent refusal %s to a structured %i and creates no owner', async (code, status) => {
    const { tenantId } = await restaurant();
    parent.claimError = new ParentRequestError(code, 409);

    const r = await rejection(run());

    expect(r.status).toBe(status);
    expect(r.body.code).toBe(code);
    expect(r.body.message).toEqual(expect.any(String));
    expect(await employeesOf(tenantId)).toHaveLength(0);
  });

  it('an unreachable parent at claim time is an honest 503 and never creates the owner', async () => {
    const { tenantId } = await restaurant();
    parent.claimError = new ParentUnavailableError('mreža pala');

    const r = await rejection(run());

    expect(r.status).toBe(503);
    expect(r.body.message).toBe('Centralni admin trenutno nije dostupan, pokušajte ponovo.');
    expect(await employeesOf(tenantId)).toHaveLength(0);
  });

  it('an unreachable parent while locating the invite is a 503 too, not "invalid"', async () => {
    await restaurant();
    parent.lookupError = new ParentUnavailableError('mreža pala');

    const r = await rejection(run());

    expect(r.status).toBe(503);
    expect(parent.claims).toHaveLength(0);
  });

  it('with the parent link unconfigured it is a 503, not a silent success', async () => {
    const { tenantId } = await restaurant();
    service = new OwnerActivationService(db as any, hasher, null);

    expect((await rejection(run())).status).toBe(503);
    expect(await employeesOf(tenantId)).toHaveLength(0);
  });

  it('skips used and expired invites, so they look like any other wrong e-mail', async () => {
    const used = await restaurant('stari@example.rs');
    parent.invites.get(used.subscriptionId)!.usedAt = new Date().toISOString();
    const expired = await restaurant('istekao@example.rs');
    parent.invites.get(expired.subscriptionId)!.expiresAt = new Date(
      Date.now() - 1000
    ).toISOString();

    for (const email of ['stari@example.rs', 'istekao@example.rs']) {
      expect((await rejection(run({ email }))).body.code).toBe('invite_invalid');
    }
    expect(parent.claims).toHaveLength(0);
  });

  it('a restaurant that already has an owner is not a candidate', async () => {
    const { tenantId } = await restaurant();
    await run();
    parent.claims.length = 0;
    parent.inviteLookups = 0;
    // Same e-mail, new invite for the same subscription: the tenant is already activated.
    for (const inv of parent.invites.values()) inv.usedAt = null;

    const r = await rejection(run());

    expect(r.body.code).toBe('invite_invalid');
    expect(parent.claims).toHaveLength(0);
    expect(await employeesOf(tenantId)).toHaveLength(1);
  });

  it('the candidate scan is bounded: a restaurant beyond the newest 50 is not reached', async () => {
    const old = await restaurant('daleko@example.rs');
    // Make `old` definitively the oldest.
    await db
      .update(schema.tenants)
      .set({ createdAt: new Date(Date.now() - 24 * 3600_000) })
      .where(eq(schema.tenants.id, old.tenantId));
    for (let i = 0; i < MAX_ACTIVATION_CANDIDATES; i++) await restaurant(`n${i}@example.rs`);

    const r = await rejection(run({ email: 'daleko@example.rs' }));

    expect(r.body.code).toBe('invite_invalid');
    expect(parent.inviteLookups).toBeLessThanOrEqual(MAX_ACTIVATION_CANDIDATES);
  });

  it('hashes the password on the no-match path too (no timing oracle for "has an invite")', async () => {
    await restaurant();
    const hash = jest.spyOn(hasher, 'hash');
    try {
      await rejection(run({ email: 'niko-me-ne-zna@example.rs' }));
      expect(hash).toHaveBeenCalledTimes(1);
      expect(parent.claims).toHaveLength(0);
    } finally {
      hash.mockRestore();
    }
  });

  it('refuses before the claim when the e-mail already belongs to an employee (any casing)', async () => {
    const { tenantId } = await restaurant();
    await db.insert(schema.employees).values({
      tenantId,
      email: 'VLASNIK@example.RS',
      firstName: 'Neko',
      isActive: true,
    });

    expect((await rejection(run())).body.code).toBe('invite_invalid');
    expect(parent.claims).toHaveLength(0);
  });

  it('refuses before the claim when the restaurant has no Owner role', async () => {
    const { tenantId } = await restaurant();
    await db
      .delete(schema.roles)
      .where(and(eq(schema.roles.tenantId, tenantId), eq(schema.roles.name, 'Owner')));

    expect((await rejection(run())).body.code).toBe('invite_invalid');
    expect(parent.claims).toHaveLength(0);
    expect(await employeesOf(tenantId)).toHaveLength(0);
  });

  it('a transient failure creating the owner after the claim is retried and succeeds', async () => {
    const { tenantId } = await restaurant();
    const real = (service as any).createOwner.bind(service);
    const create = jest
      .spyOn(service as any, 'createOwner')
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockImplementation(real);

    const owner = await run();

    expect(owner.tenantId).toBe(tenantId);
    expect(create).toHaveBeenCalledTimes(2);
    expect(parent.claims).toHaveLength(1);
    expect(await employeesOf(tenantId)).toHaveLength(1);
  });

  it('a persistent failure after the claim is a loud log and a 503 telling the user to call support', async () => {
    const { tenantId, subscriptionId } = await restaurant();
    const create = jest
      .spyOn(service as any, 'createOwner')
      .mockRejectedValue(new Error('db down'));
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const r = await rejection(run());

      expect(r.status).toBe(503);
      expect(r.body.code).toBe('owner_not_created');
      expect(r.body.message).toContain('Obratite se podršci');
      expect(create).toHaveBeenCalledTimes(4); // first try + three retries
      const line = logged.mock.calls.map((c) => String(c[0])).join('\n');
      expect(line).toContain('pozivnica iskorišćena, vlasnik nije napravljen');
      expect(line).toContain(tenantId);
      expect(line).toContain(subscriptionId);
    } finally {
      logged.mockRestore();
    }
  });

  it('two restaurants under one e-mail: a wrong code for the newest falls through to the older one', async () => {
    const older = await restaurant();
    await db
      .update(schema.tenants)
      .set({ createdAt: new Date(Date.now() + 3600_000) })
      .where(eq(schema.tenants.id, older.tenantId));
    const newer = await restaurant();
    // Both in the future: leftovers of earlier tests would otherwise fill the newest-50 window.
    await db
      .update(schema.tenants)
      .set({ createdAt: new Date(Date.now() + 7200_000) })
      .where(eq(schema.tenants.id, newer.tenantId));
    parent.invites.get(newer.subscriptionId)!.code = 'DRUGI-KOD';

    const owner = await run();

    expect(owner.tenantId).toBe(older.tenantId);
    expect(parent.claims.map((c) => c.subscriptionId)).toEqual([
      newer.subscriptionId,
      older.subscriptionId,
    ]);
  });

  it('two restaurants under one e-mail: the first answer that is not "invalid" ends the search', async () => {
    const older = await restaurant();
    await db
      .update(schema.tenants)
      .set({ createdAt: new Date(Date.now() + 3600_000) })
      .where(eq(schema.tenants.id, older.tenantId));
    const newer = await restaurant();
    await db
      .update(schema.tenants)
      .set({ createdAt: new Date(Date.now() + 7200_000) })
      .where(eq(schema.tenants.id, newer.tenantId));
    parent.claimError = new ParentRequestError('invite_locked', 409);

    expect((await rejection(run())).body.code).toBe('invite_locked');
    expect(parent.claims).toHaveLength(1);
  });

  it('a 4xx about one subscription skips only that candidate; 401/403 is an outage', async () => {
    const good = await restaurant();
    const bad = await restaurant('drugi@example.rs');
    parent.lookupErrors.set(bad.subscriptionId, new ParentRequestError('bad_request', 400));
    const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      expect((await run()).tenantId).toBe(good.tenantId);
      expect(warned.mock.calls.map((c) => String(c[0])).join('\n')).toContain(bad.subscriptionId);
    } finally {
      warned.mockRestore();
    }

    const second = await restaurant('treci@example.rs');
    parent.lookupErrors.set(second.subscriptionId, new ParentRequestError('forbidden', 403));
    expect((await rejection(run({ email: 'treci@example.rs' }))).status).toBe(503);
  });

  it('the unique (tenant, e-mail) index stops a second owner from being created for one tenant', async () => {
    const { tenantId } = await restaurant();
    const create = (service as any).createOwner.bind(service) as (
      t: string,
      e: string,
      h: string
    ) => Promise<unknown>;

    await create(tenantId, 'vlasnik@example.rs', 'hash');
    const second = await rejection(create(tenantId, 'vlasnik@example.rs', 'hash'));

    expect(second.body.code).toBe('invite_used');
    const emps = await employeesOf(tenantId);
    expect(emps).toHaveLength(1);
    const links = await db
      .select()
      .from(schema.employeeRoles)
      .where(and(eq(schema.employeeRoles.employeeId, emps[0].id)));
    expect(links).toHaveLength(1);
  });

  // Needs a real server (see concurrency-guard.ts); on PGlite the guard fails it on purpose.
  describe('under real concurrency', () => {
    beforeAll(() => {
      requireRealConcurrency();
    });

    // This proves the FAKE parent's atomicity (its check-and-consume is one tick), i.e. that
    // POS behaves correctly when the parent is single-winner. The parent's real conditional
    // UPDATE is proven in Centralni admin, not here.
    it('two parallel activations of the same invite: one owner, the other refused as used', async () => {
      const { tenantId } = await restaurant();

      const results = await Promise.allSettled([run(), run()]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      // Two outcomes are both correct, and which one the loser gets depends on timing (found by the
      // first run on a real Postgres 16, 2026-10-17): if it passed the candidate scan before the
      // winner claimed, the parent answers invite_used; if it scanned after, the used invite and the
      // restaurant that now has an owner are filtered out BY DESIGN (a used invite must look like any
      // other wrong e-mail), so it gets invite_invalid. What must hold either way is the refusal and
      // the single owner below.
      expect(['invite_used', 'invite_invalid']).toContain(lost.reason.getResponse().code);
      expect(await employeesOf(tenantId)).toHaveLength(1);
    });

    // Defence in depth: even if the parent let BOTH claims through, the unique
    // (tenant, e-mail) index must still leave exactly one owner.
    it('when the parent claim succeeds twice, the unique index rejects the second owner', async () => {
      const { tenantId } = await restaurant();
      parent.noConsume = true;

      const results = await Promise.allSettled([run(), run()]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      // Same race as the test above: a loser that scans after the winner committed never reaches the
      // parent (one claim, invite_invalid); one that scanned first claims too (two claims) and the
      // unique index refuses it (invite_used). Either way exactly one owner exists.
      expect([1, 2]).toContain(parent.claims.length);
      const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(lost.reason.getResponse().code).toBe(
        parent.claims.length === 2 ? 'invite_used' : 'invite_invalid'
      );
      expect(await employeesOf(tenantId)).toHaveLength(1);
    });
  });
});
