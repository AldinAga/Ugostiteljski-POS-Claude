import { EmployeeService } from './employee.service';
import { NotFoundException } from '@nestjs/common';
import * as schema from '../../database/schema';
import { PasswordHasherService } from '../../common/security/password-hasher.service';

type Row = Record<string, any>;

// Thenable + chainable query result mirroring the drizzle builder shape used
// throughout this codebase's service specs (see order.service.spec.ts's `q`).
function q(rows: Row[]) {
  const promise = Promise.resolve(rows);
  const result: any = {
    limit: jest.fn(() => q(rows)),
    orderBy: jest.fn(() => q(rows)),
    returning: jest.fn(() => Promise.resolve(rows)),
    for: jest.fn(() => Promise.resolve(rows)), // SELECT ... FOR UPDATE (employee row lock)
    then: promise.then.bind(promise),
    catch: promise.catch.bind(promise),
  };
  return result;
}

function makeDb(employeeRow: Row | null, opts: { updateRows?: Row[] } = {}) {
  const selectResult = employeeRow ? [employeeRow] : [];
  const updateRows = opts.updateRows ?? (employeeRow ? [employeeRow] : []);

  const db: any = {
    // The write and the key revocation share one transaction; the fake just runs it.
    transaction: jest.fn(async (fn: (tx: any) => Promise<unknown>) => fn(db)),
    select: jest.fn((_cols?: any) => ({
      from: jest.fn((table: any) =>
        table === schema.employeeRoles
          ? {
              where: jest.fn(() => q([])),
              innerJoin: jest.fn(() => ({ where: jest.fn(() => q([])) })),
            }
          : { where: jest.fn(() => q(selectResult)) }
      ),
    })),
    update: jest.fn(() => ({
      set: jest.fn(() => ({
        where: jest.fn(() => q(updateRows)),
      })),
    })),
    insert: jest.fn(() => ({
      values: jest.fn(() => ({
        onConflictDoNothing: jest.fn(() => ({
          returning: jest.fn().mockResolvedValue([{ roleId: 'role-1' }]),
        })),
      })),
    })),
    delete: jest.fn(() => ({
      where: jest.fn().mockResolvedValue(undefined),
    })),
  };
  return db;
}

const passwordHasher = {} as PasswordHasherService;
const PIN_KEY = 'p'.repeat(40);

describe('EmployeeService — tenant scoping (IDOR fix)', () => {
  const employee = { id: 'emp-1', tenantId: 't1', firstName: 'A', lastName: 'B', isActive: true };

  describe('findById', () => {
    it('vraća zaposlenog kad tenantId odgovara (same-tenant access)', async () => {
      const db = makeDb(employee);
      const service = new EmployeeService(db as any, passwordHasher, PIN_KEY);
      await expect(service.findById('emp-1', 't1')).resolves.toEqual(employee);
    });

    it('baca NotFoundException kad zaposleni ne postoji', async () => {
      const db = makeDb(null);
      const service = new EmployeeService(db as any, passwordHasher, PIN_KEY);
      await expect(service.findById('nema', 't1')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('ne vraća zaposlenog drugog tenanta (cross-tenant -> 404)', async () => {
      // tenant filter is applied at the query layer; simulate a miss by
      // returning no rows when a foreign tenantId is supplied.
      const db = makeDb(null);
      const service = new EmployeeService(db as any, passwordHasher, PIN_KEY);
      await expect(service.findById('emp-1', 't2')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('update', () => {
    it('ažurira zaposlenog istog tenanta', async () => {
      const db = makeDb(employee);
      const service = new EmployeeService(db as any, passwordHasher, PIN_KEY);
      await expect(service.update('emp-1', { firstName: 'X' }, 't1')).resolves.toEqual(employee);
    });

    it('baca NotFoundException kad update ne pogodi nijedan red (cross-tenant)', async () => {
      const db = makeDb(employee, { updateRows: [] });
      const service = new EmployeeService(db as any, passwordHasher, PIN_KEY);
      await expect(service.update('emp-1', { firstName: 'X' }, 't2')).rejects.toBeInstanceOf(
        NotFoundException
      );
    });
  });

  describe('delete', () => {
    it('deaktivira zaposlenog istog tenanta', async () => {
      const db = makeDb(employee, { updateRows: [{ id: 'emp-1' }] });
      const service = new EmployeeService(db as any, passwordHasher, PIN_KEY);
      await expect(service.delete('emp-1', 't1')).resolves.toBeUndefined();
    });

    it('baca NotFoundException za cross-tenant delete', async () => {
      const db = makeDb(employee, { updateRows: [] });
      const service = new EmployeeService(db as any, passwordHasher, PIN_KEY);
      await expect(service.delete('emp-1', 't2')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('assignRole / revokeRole / getRoles', () => {
    it('assignRole radi kad zaposleni pripada tenantu', async () => {
      const db = makeDb(employee);
      const service = new EmployeeService(db as any, passwordHasher, PIN_KEY);
      await expect(service.assignRole('emp-1', 'role-1', 't1')).resolves.toBeUndefined();
    });

    it('assignRole baca NotFoundException za tuđi tenant', async () => {
      const db = makeDb(null);
      const service = new EmployeeService(db as any, passwordHasher, PIN_KEY);
      await expect(service.assignRole('emp-1', 'role-1', 't2')).rejects.toBeInstanceOf(
        NotFoundException
      );
    });

    it('revokeRole baca NotFoundException za tuđi tenant', async () => {
      const db = makeDb(null);
      const service = new EmployeeService(db as any, passwordHasher, PIN_KEY);
      await expect(service.revokeRole('emp-1', 'role-1', 't2')).rejects.toBeInstanceOf(
        NotFoundException
      );
    });

    it('getRoles baca NotFoundException za tuđi tenant', async () => {
      const db = makeDb(null);
      const service = new EmployeeService(db as any, passwordHasher, PIN_KEY);
      await expect(service.getRoles('emp-1', 't2')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('getRoles radi kad zaposleni pripada tenantu', async () => {
      const db = makeDb(employee);
      const service = new EmployeeService(db as any, passwordHasher, PIN_KEY);
      await expect(service.getRoles('emp-1', 't1')).resolves.toEqual([]);
    });
  });
});
