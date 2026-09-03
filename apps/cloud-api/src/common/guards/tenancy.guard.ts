import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SKIP_TENANCY_KEY } from './tenancy.decorator';

/**
 * Global Tenancy Guard
 *
 * JwtAuthGuard runs first and establishes request.tenantId. This guard only
 * validates route-specific selectors supplied by the client against that
 * authenticated value; it never establishes tenant identity itself.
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

    const authenticatedTenantId = String(request.tenantId ?? '').trim();
    if (!authenticatedTenantId) throw new ForbiddenException('Authenticated tenant required');

    const selectors = [
      request.headers?.['x-tenant-id'],
      request.query?.tenantId,
      request.params?.tenantId,
      request.body?.tenantId,
    ].flatMap((value) => (Array.isArray(value) ? value : [value]));

    for (const selector of selectors) {
      if (selector === undefined || selector === null) continue;
      const normalized = String(selector).trim();
      if (!normalized || normalized !== authenticatedTenantId) {
        throw new ForbiddenException('Tenant selector does not match authenticated tenant');
      }
    }

    return true;
  }
}
