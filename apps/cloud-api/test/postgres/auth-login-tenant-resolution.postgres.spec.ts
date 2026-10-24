import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { AuthController } from '../../src/modules/auth/auth.controller';
import { EmployeeService } from '../../src/modules/auth/employee.service';
import { LoginDiscoveryService } from '../../src/modules/auth/login-discovery.service';
import { PasswordHasherService } from '../../src/common/security/password-hasher.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * POST /auth/login without a tenantId, against real SQL and the real argon2 hasher: the
 * candidate query, the tenant-scoped verify that follows it, and the rule "a restaurant is only
 * ever named to someone who proved the password for it". Only the token/session plumbing is
 * stubbed; it records which (employee, tenant) a session was issued for.
 */
describe('Login without a tenantId (real Postgres)', () => {
  const run = randomUUID().slice(0, 8);
  const hasher = new PasswordHasherService();
  const issued: Array<{ employeeId: string; tenantId: string }> = [];
  let controller: AuthController;
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  async function tenant(name: string): Promise<string> {
    const id = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug, status) values (${id}, ${name}, ${'login-' + id}, 'active')`
    );
    return id;
  }
  async function employee(
    tenantId: string,
    email: string,
    password: string,
    isActive = true
  ): Promise<string> {
    const id = randomUUID();
    const hash = await hasher.hash(password);
    await db.execute(
      sql`insert into employees (id, tenant_id, first_name, email, password_hash, is_active)
          values (${id}, ${tenantId}, 'x', ${email}, ${hash}, ${isActive})`
    );
    return id;
  }
  const login = (email: string, password: string, tenantId?: string) =>
    controller.login({ email, password, ...(tenantId ? { tenantId } : {}) } as any);

  beforeAll(async () => {
    db = await getPostgresTestDb();
    const tokens = {
      issueAccessToken: (employeeId: string, tenantId: string) => {
        issued.push({ employeeId, tenantId });
        return { token: 'jwt', expiresIn: 900 };
      },
    };
    controller = new AuthController(
      new EmployeeService(
        db as any,
        hasher,
        'postgres-tier-pin-lookup-key-not-a-secret-0123456789'
      ),
      tokens as any,
      {} as any,
      { isCookieCapable: () => false } as any,
      {} as any,
      {} as any,
      { isEnabled: async () => false } as any,
      {} as any,
      new LoginDiscoveryService(db as any, hasher)
    );
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });
  beforeEach(() => {
    issued.length = 0;
  });

  it('logs a lone account in to its own restaurant', async () => {
    const t = await tenant(`Sam ${run}`);
    const e = await employee(t, `sam-${run}@demo.rs`, 'lozinka-za-sam-1');
    await login(`SAM-${run}@demo.rs`, 'lozinka-za-sam-1');
    expect(issued).toEqual([{ employeeId: e, tenantId: t }]);
  });

  it('two restaurants, same e-mail and same password: 409 naming both, no session', async () => {
    const email = `dvoje-${run}@demo.rs`;
    const a = await tenant(`Aleksa ${run}`);
    const b = await tenant(`Bistro ${run}`);
    await employee(a, email, 'zajednicka-lozinka-1');
    await employee(b, email, 'zajednicka-lozinka-1');
    const err: any = await login(email, 'zajednicka-lozinka-1').catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse().code).toBe('tenant_choice_required');
    expect(err.getResponse().tenants).toEqual([
      { id: a, name: `Aleksa ${run}` },
      { id: b, name: `Bistro ${run}` },
    ]);
    expect(issued).toEqual([]);
    // The re-post with the chosen restaurant then logs in there.
    await login(email, 'zajednicka-lozinka-1', b);
    expect(issued.map((i) => i.tenantId)).toEqual([b]);
  });

  it('same e-mail, different password in one of them: logs in to the other and never names the first', async () => {
    const email = `razlika-${run}@demo.rs`;
    // The decoy is inserted FIRST, so an unscoped lookup would pick its row.
    const decoyTenant = await tenant(`Drugi ${run}`);
    await employee(decoyTenant, email, 'neka-druga-lozinka-9');
    const mine = await tenant(`Moj ${run}`);
    const mineEmp = await employee(mine, email, 'moja-lozinka-123');
    await login(email, 'moja-lozinka-123');
    expect(issued).toEqual([{ employeeId: mineEmp, tenantId: mine }]);
  });

  it('a wrong password is the same 401 whether the e-mail is in one restaurant, two, or none', async () => {
    const email = `pogresna-${run}@demo.rs`;
    await employee(await tenant(`P1 ${run}`), email, 'prava-lozinka-1');
    await employee(await tenant(`P2 ${run}`), email, 'prava-lozinka-1');
    for (const mail of [email, `niko-${run}@demo.rs`]) {
      const err: any = await login(mail, 'pogresna-lozinka').catch((e) => e);
      expect(err).toBeInstanceOf(UnauthorizedException);
      expect(JSON.stringify(err.getResponse())).not.toMatch(new RegExp(`P1 ${run}|P2 ${run}`));
    }
  });

  it('refuses an inactive employee', async () => {
    const email = `neaktivan-${run}@demo.rs`;
    await employee(await tenant(`N ${run}`), email, 'lozinka-neaktivnog-1', false);
    await expect(login(email, 'lozinka-neaktivnog-1')).rejects.toBeInstanceOf(
      UnauthorizedException
    );
    expect(issued).toEqual([]);
  });

  it('an explicit tenantId stays tenant-scoped: an account of another restaurant does not log in', async () => {
    const email = `izbor-${run}@demo.rs`;
    const a = await tenant(`Iz A ${run}`);
    const other = await tenant(`Iz B ${run}`);
    const eA = await employee(a, email, 'lozinka-za-izbor-1');
    await login(email, 'lozinka-za-izbor-1', a);
    expect(issued).toEqual([{ employeeId: eA, tenantId: a }]);
    await expect(login(email, 'lozinka-za-izbor-1', other)).rejects.toBeInstanceOf(
      UnauthorizedException
    );
  });
});

/**
 * The explicit-tenant path (a client that already knows the restaurant) must not be a cheaper
 * oracle than the tenant-less one: an absent, inactive or password-less account costs the same
 * argon2 work as a real one, and a restaurant that is not active admits nobody.
 */
describe('EmployeeService.verifyPassword (real Postgres)', () => {
  const run = randomUUID().slice(0, 8);
  const real = new PasswordHasherService();
  const verify = jest.fn((plain: string, stored: string) => real.verify(plain, stored));
  const hasher: any = { hash: (p: string) => real.hash(p), verify };
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: EmployeeService;

  async function tenantWith(status: string, email: string, password: string) {
    const id = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug, status) values (${id}, ${'V ' + status + run}, ${'v-' + id}, ${status})`
    );
    await db.execute(
      sql`insert into employees (id, tenant_id, first_name, email, password_hash, is_active)
          values (${randomUUID()}, ${id}, 'x', ${email}, ${await real.hash(password)}, true)`
    );
    return id;
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new EmployeeService(
      db as any,
      hasher,
      'postgres-tier-pin-lookup-key-not-a-secret-0123456789'
    );
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });
  beforeEach(() => verify.mockClear());

  it('an unknown e-mail still runs one argon2 verify (against a dummy hash) and returns null', async () => {
    const t = await tenantWith('active', `known-${run}@demo.rs`, 'lozinka-za-test-1');
    await expect(service.verifyPassword(t, `nobody-${run}@demo.rs`, 'x')).resolves.toBeNull();
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0][1]).toMatch(/^\$argon2/);
  });

  it('hashes the dummy once at start-up, so the first unknown e-mail does not pay for it', async () => {
    const hash = jest.fn((p: string) => real.hash(p));
    const fresh = new EmployeeService(
      db as any,
      { hash, verify } as any,
      'postgres-tier-pin-lookup-key-not-a-secret-0123456789'
    );
    await fresh.onModuleInit();
    expect(hash).toHaveBeenCalledTimes(1);

    const t = await tenantWith('active', `warm-${run}@demo.rs`, 'lozinka-za-test-4');
    await fresh.verifyPassword(t, `nobody2-${run}@demo.rs`, 'x');
    await fresh.verifyPassword(t, `nobody3-${run}@demo.rs`, 'x');
    expect(hash).toHaveBeenCalledTimes(1); // never again
  });

  it('a known account costs the same single verify', async () => {
    const email = `known2-${run}@demo.rs`;
    const t = await tenantWith('active', email, 'lozinka-za-test-2');
    await expect(service.verifyPassword(t, email, 'lozinka-za-test-2')).resolves.toMatchObject({
      email,
    });
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('a restaurant that is not active admits nobody, with the same single verify', async () => {
    const email = `susp-${run}@demo.rs`;
    const t = await tenantWith('suspended', email, 'lozinka-za-test-3');
    await expect(service.verifyPassword(t, email, 'lozinka-za-test-3')).resolves.toBeNull();
    expect(verify).toHaveBeenCalledTimes(1);
  });
});
