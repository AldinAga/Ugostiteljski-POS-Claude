import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { EmployeeService } from './employee.service';
import * as schema from '../../database/schema';
import { pinLookup } from '../../common/auth/pin-lookup';
import { PasswordHasherService } from '../../common/security/password-hasher.service';

type Row = Record<string, any>;

const PIN_KEY = 'p'.repeat(40);
const PIN_INDEX = 'employees_pin_lookup_tenant_idx';

const hasher = {
  hash: jest.fn(async (pin: string) => `argon2:${pin}`),
  verify: jest.fn(),
} as unknown as PasswordHasherService;

// A db whose update/insert chains end in the given outcome, capturing what was written.
function writeDb(outcome: { rows?: Row[]; error?: unknown }) {
  const written: { set?: Row; values?: Row; revoked?: boolean } = {};
  const finish = () =>
    outcome.error ? Promise.reject(outcome.error) : Promise.resolve(outcome.rows ?? []);
  const db: any = {
    // The employee write and the key revocation share one transaction; the fake just runs it.
    transaction: jest.fn(async (fn: (tx: any) => Promise<unknown>) => fn(db)),
    // The employee-row lock (SELECT ... FOR UPDATE) taken before every credential change.
    select: jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => ({
          for: jest.fn(() => Promise.resolve([{ id: 'e1', isActive: true, updatedAt: null }])),
        })),
      })),
    })),
    update: jest.fn((table: unknown) => ({
      set: jest.fn((v: Row) => {
        if (table === schema.mcpApiKeys) {
          written.revoked = true;
          return { where: jest.fn(() => Promise.resolve([])) };
        }
        written.set = v;
        return { where: jest.fn(() => ({ returning: jest.fn(finish) })) };
      }),
    })),
    insert: jest.fn(() => ({
      values: jest.fn((v: Row) => {
        written.values = v;
        return { returning: jest.fn(finish) };
      }),
    })),
  };
  return { db, written };
}

const uniqueViolation = (constraint: string, wrapped = false) => {
  const pg = Object.assign(new Error('duplicate key'), { code: '23505', constraint });
  return wrapped ? Object.assign(new Error('Failed query'), { cause: pg }) : pg;
};

const createInput = {
  tenantId: 't1',
  firstName: 'A',
  lastName: 'B',
  employeeCode: 'E1',
  pin: '4821',
};

describe('EmployeeService.setPin sessions', () => {
  it('stamps credentials_changed_at in the PIN statement and forgets the cached answer', async () => {
    const { db, written } = writeDb({ rows: [{ id: 'e1' }] });
    const sessions = { forget: jest.fn() };
    await new EmployeeService(db as any, hasher, PIN_KEY, sessions as any).setPin(
      't1',
      'e1',
      '4821'
    );
    expect(written.set?.credentialsChangedAt).toBeInstanceOf(Date);
    expect(sessions.forget).toHaveBeenCalledWith('t1', 'e1');
  });

  it('keepSessions leaves the stamp alone', async () => {
    const { db, written } = writeDb({ rows: [{ id: 'e1' }] });
    await new EmployeeService(db as any, hasher, PIN_KEY).setPin('t1', 'e1', '4821', db, {
      keepSessions: true,
    });
    expect(written.set).not.toHaveProperty('credentialsChangedAt');
  });

  it('a refused PIN does not forget anything (nothing changed)', async () => {
    const { db } = writeDb({ rows: [] });
    const sessions = { forget: jest.fn() };
    await expect(
      new EmployeeService(db as any, hasher, PIN_KEY, sessions as any).setPin('t1', 'e1', '4821')
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(sessions.forget).not.toHaveBeenCalled();
  });

  it('deactivation and role changes forget it too', async () => {
    const { db } = writeDb({ rows: [{ id: 'e1' }] });
    const sessions = { forget: jest.fn() };
    const svc = new EmployeeService(db as any, hasher, PIN_KEY, sessions as any);
    await svc.delete('e1', 't1');
    expect(sessions.forget).toHaveBeenCalledWith('t1', 'e1');
  });
});

describe('EmployeeService.setPin', () => {
  it('writes pin_hash and pin_lookup in the same UPDATE', async () => {
    const { db, written } = writeDb({ rows: [{ id: 'e1' }] });
    const service = new EmployeeService(db as any, hasher, PIN_KEY);
    await service.setPin('t1', 'e1', '4821');
    const employeeWrites = db.update.mock.calls.filter((c: any[]) => c[0] !== schema.mcpApiKeys);
    expect(employeeWrites).toHaveLength(1);
    expect(written.set).toMatchObject({
      pinHash: 'argon2:4821',
      pinLookup: pinLookup(PIN_KEY, 't1', '4821'),
    });
    // The new PIN ends the employee's automation keys in the same transaction.
    expect(written.revoked).toBe(true);
  });

  it.each(['123', '1234567', 'abcd', '12 34', ''])(
    'rejects the malformed PIN %j with PIN_FORMAT before touching the database',
    async (pin) => {
      const { db } = writeDb({ rows: [{ id: 'e1' }] });
      const service = new EmployeeService(db as any, hasher, PIN_KEY);
      const err: any = await service.setPin('t1', 'e1', pin).catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.getResponse()).toMatchObject({
        code: 'PIN_FORMAT',
        message: 'PIN mora imati 4 do 6 cifara.',
      });
      expect(db.update).not.toHaveBeenCalled();
    }
  );

  it.each([false, true])(
    'maps a unique violation on the PIN index (wrapped: %s) to PIN_TAKEN',
    async (wrapped) => {
      const { db } = writeDb({ error: uniqueViolation(PIN_INDEX, wrapped) });
      const service = new EmployeeService(db as any, hasher, PIN_KEY);
      const err: any = await service.setPin('t1', 'e1', '4821').catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({
        code: 'PIN_TAKEN',
        message: 'Ovaj PIN već koristi drugi zaposleni. Izaberite drugi.',
      });
    }
  );

  it('does not call another unique violation a taken PIN', async () => {
    const other = uniqueViolation('employees_code_tenant_idx');
    const { db } = writeDb({ error: other });
    const service = new EmployeeService(db as any, hasher, PIN_KEY);
    await expect(service.setPin('t1', 'e1', '4821')).rejects.toBe(other);
  });

  it('answers NotFound when no row of this tenant matched', async () => {
    const { db } = writeDb({ rows: [] });
    const service = new EmployeeService(db as any, hasher, PIN_KEY);
    await expect(service.setPin('t1', 'e-other', '4821')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('EmployeeService.create — PIN handling', () => {
  it('writes pin_lookup next to pin_hash in the insert', async () => {
    const { db, written } = writeDb({ rows: [{ id: 'e1' }] });
    const service = new EmployeeService(db as any, hasher, PIN_KEY);
    await service.create(createInput);
    expect(written.values).toMatchObject({
      pinHash: 'argon2:4821',
      pinLookup: pinLookup(PIN_KEY, 't1', '4821'),
    });
  });

  it('maps a duplicate PIN to PIN_TAKEN instead of a raw 23505', async () => {
    const { db } = writeDb({ error: uniqueViolation(PIN_INDEX) });
    const service = new EmployeeService(db as any, hasher, PIN_KEY);
    const err: any = await service.create(createInput).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'PIN_TAKEN' });
  });

  it('rejects a malformed PIN with PIN_FORMAT before inserting', async () => {
    const { db } = writeDb({ rows: [{ id: 'e1' }] });
    const service = new EmployeeService(db as any, hasher, PIN_KEY);
    const err: any = await service.create({ ...createInput, pin: '12' }).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'PIN_FORMAT' });
    expect(db.insert).not.toHaveBeenCalled();
  });
});

describe('EmployeeService: deactivation drops the PIN', () => {
  it('delete (deactivate) nulls pin_hash and pin_lookup in the same UPDATE', async () => {
    const { db, written } = writeDb({ rows: [{ id: 'e1' }] });
    const service = new EmployeeService(db as any, hasher, PIN_KEY);
    await service.delete('e1', 't1');
    expect(db.update.mock.calls.filter((c: any[]) => c[0] !== schema.mcpApiKeys)).toHaveLength(1);
    expect(written.set).toMatchObject({ isActive: false, pinHash: null, pinLookup: null });
    expect(written.revoked).toBe(true); // keys end with the employee, in the same transaction
  });

  it('update with isActive:false does the same', async () => {
    const { db, written } = writeDb({ rows: [{ id: 'e1' }] });
    const service = new EmployeeService(db as any, hasher, PIN_KEY);
    await service.update('e1', { isActive: false }, 't1');
    expect(written.set).toMatchObject({ isActive: false, pinHash: null, pinLookup: null });
  });

  it('update that keeps the employee active leaves the PIN alone', async () => {
    const { db, written } = writeDb({ rows: [{ id: 'e1' }] });
    const service = new EmployeeService(db as any, hasher, PIN_KEY);
    await service.update('e1', { firstName: 'Ana' }, 't1');
    expect(written.set).not.toHaveProperty('pinHash');
    expect(written.set).not.toHaveProperty('pinLookup');
  });
});
