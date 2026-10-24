import { ConflictException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { pinLookup } from '../../src/common/auth/pin-lookup';
import { PasswordHasherService } from '../../src/common/security/password-hasher.service';
import { EmployeeService } from '../../src/modules/auth/employee.service';
import { FirstRunStepsService } from '../../src/modules/onboarding/first-run-steps.service';
import { OnboardingService } from '../../src/modules/onboarding/onboarding.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * The owner-PIN step writes the CALLER's own PIN and claims `owner_pin` in one transaction. These
 * run against SQL because the guarantees (the tenant/employee predicate of the UPDATE, the unique
 * PIN index, a claim that rolls back with a failed write) live in statements a fake would not run.
 */
describe('first-run step "Vaš PIN za kasu"', () => {
  const KEY = 'owner-pin-spec-key-0123456789abcdefgh';
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let onboarding: OnboardingService;
  let employees: EmployeeService;
  let service: FirstRunStepsService;

  async function tenant(label: string): Promise<string> {
    const id = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${id}, ${label}, ${label + '-' + id})`
    );
    return id;
  }

  async function employee(tenantId: string, code: string) {
    const [row] = await db
      .insert(schema.employees)
      .values({
        id: randomUUID(),
        tenantId,
        firstName: code,
        lastName: 'Test',
        employeeCode: code,
        isActive: true,
      })
      .returning();
    return row;
  }

  async function stored(employeeId: string) {
    const [row] = await db
      .select({ pinHash: schema.employees.pinHash, pinLookup: schema.employees.pinLookup })
      .from(schema.employees)
      .where(eq(schema.employees.id, employeeId));
    return row;
  }

  async function stepStatus(tenantId: string) {
    const progress = await onboarding.getProgress(tenantId);
    return progress.steps.find((s) => s.key === 'owner_pin')?.status;
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    onboarding = new OnboardingService(db as any);
    employees = new EmployeeService(db as any, new PasswordHasherService(), KEY);
    service = new FirstRunStepsService(db as any, onboarding, employees);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it("sets the caller's PIN and claims owner_pin", async () => {
    const t = await tenant('pin-ok');
    const owner = await employee(t, 'O1');

    await service.setOwnerPin(t, owner.id, '4821');

    const row = await stored(owner.id);
    expect(row.pinLookup).toBe(pinLookup(KEY, t, '4821'));
    expect(row.pinHash).toBeTruthy();
    expect(await stepStatus(t)).toBe('done');
  });

  it("the PIN is written to the caller's row even when another employee exists", async () => {
    const t = await tenant('pin-other');
    const other = await employee(t, 'X1');
    const owner = await employee(t, 'O1');

    await service.setOwnerPin(t, owner.id, '4821');

    expect((await stored(owner.id)).pinLookup).toBe(pinLookup(KEY, t, '4821'));
    expect(await stored(other.id)).toEqual({ pinHash: null, pinLookup: null });
  });

  it('PIN_TAKEN propagates as a 409 and the step stays pending', async () => {
    const t = await tenant('pin-taken');
    const other = await employee(t, 'X1');
    await employees.setPin(t, other.id, '4821');
    const owner = await employee(t, 'O1');

    const err: any = await service.setOwnerPin(t, owner.id, '4821').catch((e) => e);

    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({
      code: 'PIN_TAKEN',
      message: 'Ovaj PIN već koristi drugi zaposleni. Izaberite drugi.',
    });
    expect(await stored(owner.id)).toEqual({ pinHash: null, pinLookup: null });
    expect(await stepStatus(t)).toBe('pending');
  });

  it('a malformed PIN is refused and leaves the step pending', async () => {
    const t = await tenant('pin-format');
    const owner = await employee(t, 'O1');

    await expect(service.setOwnerPin(t, owner.id, '12')).rejects.toMatchObject({
      response: { code: 'PIN_FORMAT' },
    });
    expect(await stepStatus(t)).toBe('pending');
  });

  it('an employee of another restaurant is not found: nothing is written, nothing claimed', async () => {
    const mine = await tenant('pin-mine');
    const theirs = await tenant('pin-theirs');
    const stranger = await employee(theirs, 'S1');

    await expect(service.setOwnerPin(mine, stranger.id, '4821')).rejects.toBeInstanceOf(
      NotFoundException
    );

    expect(await stored(stranger.id)).toEqual({ pinHash: null, pinLookup: null });
    expect(await stepStatus(mine)).toBe('pending');
  });

  it('a settled step writes nothing and says so', async () => {
    const t = await tenant('pin-settled');
    const owner = await employee(t, 'O1');
    await service.setOwnerPin(t, owner.id, '4821');
    const before = await stored(owner.id);

    const err: any = await service.setOwnerPin(t, owner.id, '9173').catch((e) => e);

    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toContain('PIN');
    expect(await stored(owner.id)).toEqual(before);
    expect(await stepStatus(t)).toBe('done');
  });

  it('a skipped step can still be completed and upgrades to done', async () => {
    const t = await tenant('pin-skipped');
    const owner = await employee(t, 'O1');
    await onboarding.skip(t, 'owner_pin');

    await service.setOwnerPin(t, owner.id, '4821');

    expect((await stored(owner.id)).pinLookup).toBe(pinLookup(KEY, t, '4821'));
    expect(await stepStatus(t)).toBe('done');
  });
});
