import { RoleService } from './role.service';
import { NotFoundException } from '@nestjs/common';

type Row = Record<string, any>;

function q(rows: Row[]) {
  const promise = Promise.resolve(rows);
  const result: any = {
    limit: jest.fn(() => q(rows)),
    orderBy: jest.fn(() => q(rows)),
    returning: jest.fn(() => Promise.resolve(rows)),
    then: promise.then.bind(promise),
    catch: promise.catch.bind(promise),
  };
  return result;
}

function makeDb(roleRow: Row | null, opts: { updateRows?: Row[]; deleteRows?: Row[] } = {}) {
  const selectResult = roleRow ? [roleRow] : [];
  const updateRows = opts.updateRows ?? (roleRow ? [roleRow] : []);
  // `delete` now RETURNS the rows it claimed — `RoleService.delete` makes the
  // DELETE itself the guard rather than reading first, so what it returns is
  // the whole answer. This harness cannot evaluate a WHERE clause, so the
  // caller states what the DELETE matched; the real scoping proof lives in
  // test/postgres/tenant-isolation.postgres.spec.ts, which can.
  const deleteRows = opts.deleteRows ?? (roleRow && !roleRow.isSystem ? [roleRow] : []);

  return {
    select: jest.fn(() => ({
      from: jest.fn((_table: any) => ({ where: jest.fn(() => q(selectResult)) })),
    })),
    update: jest.fn(() => ({
      set: jest.fn(() => ({
        where: jest.fn(() => q(updateRows)),
      })),
    })),
    insert: jest.fn(() => ({
      values: jest.fn(() => ({
        onConflictDoNothing: jest.fn().mockResolvedValue(undefined),
      })),
    })),
    delete: jest.fn(() => ({
      where: jest.fn(() => q(deleteRows)),
    })),
  };
}

describe('RoleService — tenant scoping (IDOR fix)', () => {
  const role = { id: 'role-1', tenantId: 't1', name: 'Waiter', isSystem: false };

  describe('findById', () => {
    it('vraća ulogu kad tenantId odgovara (same-tenant access)', async () => {
      const db = makeDb(role);
      const service = new RoleService(db as any);
      await expect(service.findById('role-1', 't1')).resolves.toEqual(role);
    });

    it('baca NotFoundException kad uloga ne postoji', async () => {
      const db = makeDb(null);
      const service = new RoleService(db as any);
      await expect(service.findById('nema', 't1')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('ne vraća ulogu drugog tenanta (cross-tenant -> 404)', async () => {
      const db = makeDb(null);
      const service = new RoleService(db as any);
      await expect(service.findById('role-1', 't2')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('update', () => {
    it('ažurira ulogu istog tenanta', async () => {
      const db = makeDb(role);
      const service = new RoleService(db as any);
      await expect(service.update('role-1', { name: 'X' }, 't1')).resolves.toEqual(role);
    });

    it('baca NotFoundException kad update ne pogodi nijedan red (cross-tenant)', async () => {
      const db = makeDb(role, { updateRows: [] });
      const service = new RoleService(db as any);
      await expect(service.update('role-1', { name: 'X' }, 't2')).rejects.toBeInstanceOf(
        NotFoundException
      );
    });
  });

  describe('delete', () => {
    it('briše ulogu istog tenanta (nije sistemska)', async () => {
      const db = makeDb(role);
      const service = new RoleService(db as any);
      await expect(service.delete('role-1', 't1')).resolves.toBeUndefined();
    });

    it('baca NotFoundException za cross-tenant delete', async () => {
      // DELETE ne pogađa ništa, pa naknadno čitanje — takođe opseženo na
      // tenanta — ne nalazi red i kaže 404. Poruka namerno ne razlikuje
      // "nije tvoja" od "ne postoji".
      const db = makeDb(null);
      const service = new RoleService(db as any);
      await expect(service.delete('role-1', 't2')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('odbija brisanje sistemske uloge (postojeće ponašanje)', async () => {
      // `isSystem` je sada predikat u samom DELETE-u: ništa nije pogođeno, a
      // naknadno čitanje red NALAZI — pa je jedini preostali razlog to što je
      // sistemska. 409, ne 500: ranije je ovde stajao goli `Error`.
      const systemRole = { ...role, isSystem: true };
      const db = makeDb(systemRole, { deleteRows: [] });
      const service = new RoleService(db as any);
      await expect(service.delete('role-1', 't1')).rejects.toThrow('Cannot delete system role');
    });
  });

  describe('assignPermission / revokePermission', () => {
    it('assignPermission radi kad uloga pripada tenantu', async () => {
      const db = makeDb(role);
      const service = new RoleService(db as any);
      await expect(
        service.assignPermission('role-1', 'orders.create', 't1')
      ).resolves.toBeUndefined();
    });

    it('assignPermission baca NotFoundException za tuđi tenant', async () => {
      const db = makeDb(null);
      const service = new RoleService(db as any);
      await expect(
        service.assignPermission('role-1', 'orders.create', 't2')
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('revokePermission baca NotFoundException za tuđi tenant', async () => {
      const db = makeDb(null);
      const service = new RoleService(db as any);
      await expect(
        service.revokePermission('role-1', 'orders.create', 't2')
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
