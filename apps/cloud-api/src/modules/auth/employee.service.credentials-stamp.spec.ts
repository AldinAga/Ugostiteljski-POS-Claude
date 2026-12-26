import { EmployeeService } from './employee.service';

/**
 * Drives the REAL EmployeeService against a chainable fake db, so the two things the offline-void
 * check depends on are exercised for real: findActiveInActiveTenant hands back the employee's
 * credentials_changed_at, and a role call that changes nothing stamps nothing.
 */
function makeDb(selectRows: unknown[], roleRows: unknown[]) {
  const select = () => {
    const chain: any = {};
    for (const m of ['from', 'innerJoin', 'where']) chain[m] = () => chain;
    chain.limit = () => Promise.resolve(selectRows);
    chain.for = () => Promise.resolve([{ id: 'e1', isActive: true, credentialsChangedAt: null }]);
    return chain;
  };
  const update = jest.fn(() => ({ set: () => ({ where: () => Promise.resolve() }) }));
  const tx = {
    select,
    update,
    insert: () => ({
      values: () => ({
        onConflictDoNothing: () => ({ returning: () => Promise.resolve(roleRows) }),
      }),
    }),
    delete: () => ({ where: () => ({ returning: () => Promise.resolve(roleRows) }) }),
  };
  return { select, update, db: { select, transaction: (fn: any) => fn(tx) } };
}

const service = (db: unknown) => new EmployeeService(db, {} as any, 'lookup-key');

describe('EmployeeService credentials_changed_at', () => {
  describe('findActiveInActiveTenant', () => {
    it('returns the employee credentials_changed_at, which the sync void check compares', async () => {
      const changedAt = new Date('2026-12-26T10:00:00.000Z');
      const { db } = makeDb([{ locationId: 'loc-1', credentialsChangedAt: changedAt }], []);

      await expect(service(db).findActiveInActiveTenant('t1', 'e1')).resolves.toEqual({
        locationId: 'loc-1',
        credentialsChangedAt: changedAt,
      });
    });

    it('reports null for an employee who never changed credentials, and null for none', async () => {
      const never = makeDb([{ locationId: null, credentialsChangedAt: null }], []);
      await expect(service(never.db).findActiveInActiveTenant('t1', 'e1')).resolves.toEqual({
        locationId: null,
        credentialsChangedAt: null,
      });

      const none = makeDb([], []);
      await expect(service(none.db).findActiveInActiveTenant('t1', 'e1')).resolves.toBeNull();
    });
  });

  describe('role changes', () => {
    it('assigning a role the employee already holds stamps nothing', async () => {
      const { db, update } = makeDb([{ id: 'x' }], []);
      await service(db).assignRole('e1', 'r1', 't1');
      expect(update).not.toHaveBeenCalled();
    });

    it('assigning a new role revokes keys and stamps the change', async () => {
      const { db, update } = makeDb([{ id: 'x' }], [{ roleId: 'r1' }]);
      await service(db).assignRole('e1', 'r1', 't1');
      expect(update).toHaveBeenCalledTimes(2); // key sweep + credentials_changed_at
    });

    it('revoking a role the employee never held stamps nothing', async () => {
      const { db, update } = makeDb([{ id: 'x' }], []);
      await service(db).revokeRole('e1', 'r1', 't1');
      expect(update).not.toHaveBeenCalled();
    });

    it('revoking a held role revokes keys and stamps the change', async () => {
      const { db, update } = makeDb([{ id: 'x' }], [{ roleId: 'r1' }]);
      await service(db).revokeRole('e1', 'r1', 't1');
      expect(update).toHaveBeenCalledTimes(2);
    });
  });
});
