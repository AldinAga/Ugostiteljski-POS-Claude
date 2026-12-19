import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RbacService } from '../../modules/auth/rbac.service';
import {
  ALLOW_KDS_TERMINAL_KEY,
  KDS_TERMINAL_PERMISSIONS,
  PERMISSION_KEY,
} from './permissions.decorator';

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

    const request = context.switchToHttp().getRequest();

    // A kitchen screen authenticated through its gateway (no employee session). It holds a fixed
    // set of permissions and nothing else, and is refused on a route that names none unless the
    // route opted in, so the default for a new route is closed, not open.
    if (!request.employeeId && request.gatewayTerminal?.terminalType === 'kds') {
      const optedIn = this.reflector.getAllAndOverride<boolean>(ALLOW_KDS_TERMINAL_KEY, [
        context.getHandler(),
        context.getClass(),
      ]);
      const allowed = requiredPermission
        ? KDS_TERMINAL_PERMISSIONS.includes(requiredPermission)
        : optedIn === true;
      if (!allowed) {
        throw new ForbiddenException(
          requiredPermission
            ? `Missing required permission: ${requiredPermission}`
            : 'Kitchen screen may not call this route'
        );
      }
      return true;
    }

    if (!requiredPermission) {
      // No permission requirement -> allow (guard is a no-op)
      return true;
    }
    // Only the authenticated tenant set by JwtAuthGuard counts. A client-supplied
    // x-tenant-id header must never stand in for it (fail closed when it is missing).
    const tenantId = request.tenantId;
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
