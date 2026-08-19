import 'reflect-metadata';
import { EmployeeController } from './employee.controller';
import { PERMISSION_KEY } from '../../common/guards/permissions.decorator';

/**
 * Proves the six previously-unguarded employee routes (findById/update/
 * delete/assignRole/revokeRole/getRoles — the IDOR finding) now carry
 * @RequirePermission(), so PermissionGuard (proven generically in
 * rbac-enforcement.e2e-spec.ts) actually rejects permission-less callers.
 */
describe('EmployeeController — RBAC metadata (IDOR fix)', () => {
  const permissionOf = (fn: Function) => Reflect.getMetadata(PERMISSION_KEY, fn);

  it.each([
    ['create', EmployeeController.prototype.create],
    ['findAll', EmployeeController.prototype.findAll],
    ['findById', EmployeeController.prototype.findById],
    ['update', EmployeeController.prototype.update],
    ['delete', EmployeeController.prototype.delete],
    ['assignRole', EmployeeController.prototype.assignRole],
    ['revokeRole', EmployeeController.prototype.revokeRole],
    ['getRoles', EmployeeController.prototype.getRoles],
  ])('%s requires tenancy.users.manage', (_name, fn) => {
    expect(permissionOf(fn)).toBe('tenancy.users.manage');
  });

  it('verifyPin (public POS PIN login) stays unguarded by permission (it is @SkipAuth)', () => {
    expect(permissionOf(EmployeeController.prototype.verifyPin)).toBeUndefined();
  });
});
