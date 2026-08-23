import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RbacService } from '../../modules/auth/rbac.service';
import { PERMISSION_KEY } from './permissions.decorator';

/**
 * NestJS guard that checks whether the caller has the required permission.
 *
 * The required permission is read from the @RequirePermission() decorator.
 * The tenantId / employeeId are read from the request object (set by
 * tenant middleware + auth). When no employeeId is present, access is denied.
 *
 * Throws 403 Forbidden when permission is missing.
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(RbacService) private readonly rbacService: RbacService
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredPermission = this.reflector.getAllAndOverride<string>(PERMISSION_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!requiredPermission) {
      // No permission requirement -> allow (guard is a no-op)
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const tenantId = request.tenantId ?? request.headers['x-tenant-id'];
    const employeeId = request.employeeId ?? request.employee?.id;

    if (!tenantId || !employeeId) {
      throw new ForbiddenException(
        'Authentication and tenant context required for permission check'
      );
    }

    const allowed = await this.rbacService.canAccess(tenantId, employeeId, requiredPermission);
    if (!allowed) {
      throw new ForbiddenException(`Missing required permission: ${requiredPermission}`);
    }
    return true;
  }
}
