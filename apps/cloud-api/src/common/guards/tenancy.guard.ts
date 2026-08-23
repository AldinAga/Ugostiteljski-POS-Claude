import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { TENANT_ID_KEY, SKIP_TENANCY_KEY } from './tenancy.decorator';

/**
 * Global Tenancy Guard
 *
 * Extracts tenantId from:
 * 1. Request object (set by tenant middleware) - request.tenantId
 * 2. Header - x-tenant-id
 * 3. Query parameter - tenantId
 *
 * If @SkipTenancy() decorator is present, guard is a no-op.
 * If no tenantId found and tenancy is not skipped, throws 403.
 *
 * Makes tenantId available on request.tenantId for downstream use.
 */
@Injectable()
export class TenancyGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const skipTenancy = this.reflector.getAllAndOverride<boolean>(SKIP_TENANCY_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (skipTenancy) {
      return true;
    }

    const request = context.switchToHttp().getRequest();

    // Priority: middleware > header > query
    let tenantId =
      request.tenantId ??
      request.headers['x-tenant-id'] ??
      request.query?.tenantId ??
      request.params?.tenantId ??
      request.body?.tenantId;

    if (!tenantId) {
      throw new ForbiddenException(
        'Tenant context required (x-tenant-id header or tenantId query/body param)'
      );
    }

    // Normalize to string
    tenantId = String(tenantId).trim();

    if (!tenantId) {
      throw new ForbiddenException('Invalid tenantId');
    }

    // Attach to request for downstream use
    request.tenantId = tenantId;

    return true;
  }
}
