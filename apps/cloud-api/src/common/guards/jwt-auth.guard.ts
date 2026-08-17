import { Injectable, CanActivate, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SKIP_AUTH_KEY } from './jwt-auth.decorator';
import { AuthTokenService } from '../../modules/auth/auth-token.service';
import { MetricsService } from '../../modules/metrics/metrics.service';

/**
 * Global JWT auth guard.
 *
 * Reads Authorization: Bearer <token>, verifies it, and cross-checks the
 * token's tenantId against request.tenantId (already set by TenancyGuard,
 * which runs before this guard in the chain) to prevent a valid token for
 * one tenant being replayed against a different tenant's x-tenant-id header.
 *
 * Sets request.employeeId on success, consumed by PermissionGuard.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly authTokenService: AuthTokenService,
    private readonly metricsService: MetricsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const skipAuth = this.reflector.getAllAndOverride<boolean>(SKIP_AUTH_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skipAuth) return true;

    const request = context.switchToHttp().getRequest();
    const authHeader: string | undefined = request.headers?.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      this.metricsService.recordAuthFailure('jwt', 'missing_header');
      throw new UnauthorizedException('Missing Authorization header');
    }

    const token = authHeader.slice('Bearer '.length);
    const decoded = this.authTokenService.verifyAccessToken(token);
    if (!decoded) {
      this.metricsService.recordAuthFailure('jwt', 'invalid_token');
      throw new UnauthorizedException('Invalid or expired token');
    }

    if (request.tenantId && decoded.tenantId !== request.tenantId) {
      this.metricsService.recordAuthFailure('jwt', 'tenant_mismatch');
      throw new UnauthorizedException('Token tenant does not match request tenant context');
    }

    request.employeeId = decoded.employeeId;
    return true;
  }
}
