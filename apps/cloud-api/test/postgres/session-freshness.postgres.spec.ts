import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { eq } from 'drizzle-orm';
import { JwtAuthGuard } from '../../src/common/guards/jwt-auth.guard';
import * as schema from '../../src/database/schema';
import { AuthTokenService } from '../../src/modules/auth/auth-token.service';
import { EmployeeService } from '../../src/modules/auth/employee.service';
import { SessionFreshnessService } from '../../src/modules/auth/session-freshness.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * A token stolen before a PIN reset, a role change or a deactivation must stop working at once.
 * Real signing and verifying, the real guard and the real SQL, no mocks of the thing under test.
 */
describe('access tokens end at a credential change (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  const jwt = new JwtService({ secret: 'test-secret-do-not-use-in-prod' });
  const tokens = new AuthTokenService(jwt);
  const hasher = { hash: async (s: string) => `h:${s}`, verify: async () => true } as any;
  const PIN_KEY = 'postgres-tier-pin-lookup-key-not-a-secret-0123456789';

  beforeAll(async () => {
    db = await getPostgresTestDb();
  }, 600_000);
  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function setup(tag: string) {
    const suffix = `${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: `t-${suffix}` })
      .returning();
    const [role] = await db
      .insert(schema.roles)
      .values({ tenantId: tenant.id, name: 'cashier', isSystem: false })
      .returning();
    const [employee] = await db
      .insert(schema.employees)
      .values({ tenantId: tenant.id, email: `e-${suffix}@x.rs`, firstName: 'e' })
      .returning();
    const sessions = new SessionFreshnessService(db);
    sessions.ttlMs = 0; // no caching, so each assertion sees the database
    const employees = new EmployeeService(db as any, hasher, PIN_KEY, sessions);
    const guard = new JwtAuthGuard(
      new Reflector(),
      tokens,
      { recordAuthFailure: jest.fn() } as any,
      { readTenant: () => null } as any,
      undefined,
      sessions
    );
    // A token the thief holds: issued a minute before whatever the owner does next.
    const issue = (secondsAgo = 0) =>
      jwt.sign(
        {
          employeeId: employee.id,
          tenantId: tenant.id,
          tokenType: 'access',
          jti: Math.random().toString(36),
          iat: Math.floor(Date.now() / 1000) - secondsAgo,
        },
        { expiresIn: 900 }
      );
    const passes = async (token: string) => {
      const ctx = {
        switchToHttp: () => ({
          getRequest: () => ({ headers: { authorization: `Bearer ${token}` } }),
        }),
        getHandler: () => ({}),
        getClass: () => ({}),
      } as unknown as ExecutionContext;
      return guard.canActivate(ctx).then(
        () => true,
        (e) => {
          if (e instanceof UnauthorizedException) return false;
          throw e;
        }
      );
    };
    return { tenant, role, employee, employees, issue, passes, sessions };
  }

  it('a token issued before a PIN reset stops working; one issued after works', async () => {
    const s = await setup('pin');
    const stolen = s.issue(60);
    expect(await s.passes(stolen)).toBe(true); // control: nothing has changed yet
    await s.employees.setPin(s.tenant.id, s.employee.id, '4821');
    expect(await s.passes(stolen)).toBe(false);
    expect(await s.passes(s.issue(0))).toBe(true); // the sign-in that follows the reset
  });

  it('a role being assigned or removed ends older tokens', async () => {
    const s = await setup('role');
    const first = s.issue(60);
    expect(await s.passes(first)).toBe(true);
    await s.employees.assignRole(s.employee.id, s.role.id, s.tenant.id);
    expect(await s.passes(first)).toBe(false);
    const second = s.issue(0);
    await new Promise((r) => setTimeout(r, 1100)); // iat has second resolution
    expect(await s.passes(second)).toBe(true);
    await s.employees.revokeRole(s.employee.id, s.role.id, s.tenant.id);
    expect(await s.passes(second)).toBe(false);
  });

  it('deactivating (update or delete) ends older tokens', async () => {
    const a = await setup('off-update');
    const tokenA = a.issue(60);
    expect(await a.passes(tokenA)).toBe(true);
    await a.employees.update(a.employee.id, { isActive: false }, a.tenant.id);
    expect(await a.passes(tokenA)).toBe(false);

    const b = await setup('off-delete');
    const tokenB = b.issue(60);
    expect(await b.passes(tokenB)).toBe(true);
    await b.employees.delete(b.employee.id, b.tenant.id);
    expect(await b.passes(tokenB)).toBe(false);
  });

  it('every credential change forgets the cached answer for that employee, and a failed one does not', async () => {
    const s = await setup('forget');
    const spy = { forget: jest.fn() };
    const employees = new EmployeeService(db as any, hasher, PIN_KEY, spy as any);
    const [extra] = await db
      .insert(schema.roles)
      .values({ tenantId: s.tenant.id, name: 'extra', isSystem: false })
      .returning();
    await employees.assignRole(s.employee.id, extra.id, s.tenant.id);
    await employees.revokeRole(s.employee.id, extra.id, s.tenant.id);
    await employees.update(s.employee.id, { isActive: false }, s.tenant.id);
    expect(spy.forget).toHaveBeenCalledTimes(3);
    expect(spy.forget).toHaveBeenCalledWith(s.tenant.id, s.employee.id);
    spy.forget.mockClear();
    await expect(
      employees.update('00000000-0000-4000-8000-000000000000', { isActive: false }, s.tenant.id)
    ).rejects.toThrow();
    expect(spy.forget).not.toHaveBeenCalled();
  });

  it('an unrelated edit, or another employee being changed, leaves the token alone', async () => {
    const s = await setup('neutral');
    const other = (
      await db
        .insert(schema.employees)
        .values({ tenantId: s.tenant.id, email: `o-${Date.now()}@x.rs`, firstName: 'o' })
        .returning()
    )[0];
    const token = s.issue(60);
    await s.employees.update(s.employee.id, { firstName: 'Renamed' } as any, s.tenant.id);
    await s.employees.setPin(s.tenant.id, other.id, '7355');
    expect(await s.passes(token)).toBe(true);
  });

  it("the first-run wizard's first PIN does not end the owner's session", async () => {
    const s = await setup('first');
    const token = s.issue(60);
    await s.employees.setPin(s.tenant.id, s.employee.id, '1357', db as any, {
      keepSessions: true,
    });
    expect(await s.passes(token)).toBe(true);
    const [row] = await db
      .select({ at: schema.employees.credentialsChangedAt })
      .from(schema.employees)
      .where(eq(schema.employees.id, s.employee.id));
    expect(row.at).toBeNull();
  });

  it("a token for another employee of the same restaurant is not affected by this one's reset", async () => {
    const s = await setup('isolation');
    const [other] = await db
      .insert(schema.employees)
      .values({ tenantId: s.tenant.id, email: `w-${Date.now()}@x.rs`, firstName: 'w' })
      .returning();
    const otherToken = jwt.sign(
      {
        employeeId: other.id,
        tenantId: s.tenant.id,
        tokenType: 'access',
        jti: 'j2',
        iat: Math.floor(Date.now() / 1000) - 60,
      },
      { expiresIn: 900 }
    );
    await s.employees.setPin(s.tenant.id, s.employee.id, '2468');
    expect(await s.passes(otherToken)).toBe(true);
  });
});
