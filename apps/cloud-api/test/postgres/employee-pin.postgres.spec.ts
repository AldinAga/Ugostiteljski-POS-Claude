import { ConflictException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { pinLookup } from '../../src/common/auth/pin-lookup';
import { PasswordHasherService } from '../../src/common/security/password-hasher.service';
import { EmployeeService } from '../../src/modules/auth/employee.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * PIN-only login needs a PIN to identify exactly one employee of a restaurant. These specs run
 * against SQL because the guarantee lives in a unique index and in the tenant predicate of an
 * UPDATE, neither of which a hand-rolled fake would evaluate.
 */
describe('employee PINs (unique per tenant)', () => {
  const KEY = 'employee-pin-spec-key-0123456789abcdef';
  const hasher = new PasswordHasherService();
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: EmployeeService;

  async function tenant(label: string): Promise<string> {
    const id = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${id}, ${label}, ${label + '-' + id})`
    );
    return id;
  }

  async function employee(tenantId: string, code: string, pin?: string) {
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
    if (pin) await service.setPin(tenantId, row.id, pin);
    return row;
  }

  async function stored(employeeId: string) {
    const [row] = await db
      .select({ pinHash: schema.employees.pinHash, pinLookup: schema.employees.pinLookup })
      .from(schema.employees)
      .where(eq(schema.employees.id, employeeId));
    return row;
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new EmployeeService(db as any, hasher, KEY);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('setPin maps the unique violation to PIN_TAKEN and leaves the second employee untouched', async () => {
    const t = await tenant('taken');
    const first = await employee(t, 'A1', '4821');
    const second = await employee(t, 'A2');

    const err: any = await service.setPin(t, second.id, '4821').catch((e) => e);

    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'PIN_TAKEN' });
    expect(await stored(second.id)).toEqual({ pinHash: null, pinLookup: null });
    expect((await stored(first.id)).pinLookup).toBe(pinLookup(KEY, t, '4821'));
  });

  it('the same PIN in two tenants is allowed', async () => {
    const a = await tenant('same-a');
    const b = await tenant('same-b');
    const ea = await employee(a, 'A1', '7351');
    const eb = await employee(b, 'B1', '7351');

    expect((await stored(ea.id)).pinLookup).not.toBe((await stored(eb.id)).pinLookup);
  });

  it('an employee may set the PIN they already have', async () => {
    const t = await tenant('again');
    const e = await employee(t, 'A1', '1357');
    await expect(service.setPin(t, e.id, '1357')).resolves.toBeUndefined();
  });

  it('a new PIN frees the old one for someone else', async () => {
    const t = await tenant('free');
    const first = await employee(t, 'A1', '1111');
    const second = await employee(t, 'A2');
    await service.setPin(t, first.id, '2222');
    await expect(service.setPin(t, second.id, '1111')).resolves.toBeUndefined();
  });

  it("setPin refuses another tenant's employee with NotFound and writes nothing", async () => {
    const mine = await tenant('mine');
    const theirs = await tenant('theirs');
    const victim = await employee(theirs, 'T1');

    await expect(service.setPin(mine, victim.id, '9082')).rejects.toBeInstanceOf(NotFoundException);
    expect(await stored(victim.id)).toEqual({ pinHash: null, pinLookup: null });
  });

  it('create maps a duplicate PIN to PIN_TAKEN and inserts no row', async () => {
    const t = await tenant('create');
    await employee(t, 'A1', '5555');

    const err: any = await service
      .create({ tenantId: t, firstName: 'B', lastName: 'B', employeeCode: 'A2', pin: '5555' })
      .catch((e) => e);

    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'PIN_TAKEN' });
    expect(await service.findByCode(t, 'A2')).toBeUndefined();
  });

  it('deactivating an employee frees their PIN for someone else', async () => {
    const t = await tenant('deactivate');
    const leaver = await employee(t, 'A1', '4821');
    const newcomer = await employee(t, 'A2');

    await service.delete(leaver.id, t);

    expect(await stored(leaver.id)).toEqual({ pinHash: null, pinLookup: null });
    await expect(service.setPin(t, newcomer.id, '4821')).resolves.toBeUndefined();
    expect((await service.findByPin(t, '4821'))?.id).toBe(newcomer.id);
  });

  it('update with isActive:false frees the PIN the same way', async () => {
    const t = await tenant('update-deactivate');
    const leaver = await employee(t, 'A1', '1593');
    const newcomer = await employee(t, 'A2');

    await service.update(leaver.id, { isActive: false }, t);

    expect(await stored(leaver.id)).toEqual({ pinHash: null, pinLookup: null });
    await expect(service.setPin(t, newcomer.id, '1593')).resolves.toBeUndefined();
  });

  describe('findByPin', () => {
    it('returns the employee for the right PIN and null for a wrong one', async () => {
      const t = await tenant('find');
      const e = await employee(t, 'A1', '4821');
      await employee(t, 'A2', '1000');

      expect((await service.findByPin(t, '4821'))?.id).toBe(e.id);
      expect(await service.findByPin(t, '4822')).toBeNull();
    });

    it("does not find another tenant's employee by their PIN", async () => {
      const a = await tenant('find-a');
      const b = await tenant('find-b');
      await employee(a, 'A1', '8642');

      expect(await service.findByPin(b, '8642')).toBeNull();
    });

    it('does not find a deactivated employee', async () => {
      const t = await tenant('inactive');
      const e = await employee(t, 'A1', '3141');
      await db
        .update(schema.employees)
        .set({ isActive: false })
        .where(eq(schema.employees.id, e.id));

      expect(await service.findByPin(t, '3141')).toBeNull();
    });

    it('does not find an employee of a suspended restaurant', async () => {
      const t = await tenant('suspended');
      await employee(t, 'A1', '2718');
      await db.execute(sql`update tenants set status = 'suspended' where id = ${t}`);

      expect(await service.findByPin(t, '2718')).toBeNull();
    });

    it('returns null for a malformed PIN without a query', async () => {
      const t = await tenant('malformed');
      expect(await service.findByPin(t, 'abcd')).toBeNull();
    });
  });
});
