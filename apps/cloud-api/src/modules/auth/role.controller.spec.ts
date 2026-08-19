import 'reflect-metadata';
import { RoleController } from './role.controller';
import { PERMISSION_KEY } from '../../common/guards/permissions.decorator';

/**
 * Proves the five previously-unguarded role routes (findById/update/delete/
 * assignPermission/revokePermission — the IDOR finding) now carry
 * @RequirePermission(), so PermissionGuard (proven generically in
 * rbac-enforcement.e2e-spec.ts) actually rejects permission-less callers.
 */
describe('RoleController — RBAC metadata (IDOR fix)', () => {
  const permissionOf = (fn: Function) => Reflect.getMetadata(PERMISSION_KEY, fn);

  it.each([
    ['create', RoleController.prototype.create],
    ['findAll', RoleController.prototype.findAll],
    ['findById', RoleController.prototype.findById],
    ['update', RoleController.prototype.update],
    ['delete', RoleController.prototype.delete],
    ['assignPermission', RoleController.prototype.assignPermission],
    ['revokePermission', RoleController.prototype.revokePermission],
  ])('%s requires tenancy.roles.manage', (_name, fn) => {
    expect(permissionOf(fn)).toBe('tenancy.roles.manage');
  });
});
