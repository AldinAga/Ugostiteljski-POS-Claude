import { Injectable, CanActivate, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SKIP_AUTH_KEY } from './jwt-auth.decorator';
import { AuthTokenService } from '../../modules/auth/auth-token.service';
import { MetricsService } from '../../modules/metrics/metrics.service';
import { SessionCookieService } from '../auth';

/**
 * Global JWT auth guard.
 *
 * Reads Authorization: Bearer <token> first, then the tenant httpOnly cookie.
 * Establishes the authenticated tenant context before TenancyGuard validates
 * any request selector against it.
 *
 * Sets request.employeeId on success, consumed by PermissionGuard.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly authTokenService: AuthTokenService,
    private readonly metricsService: MetricsService,
    private readonly sessionCookies: SessionCookieService
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const skipAuth = this.reflector.getAllAndOverride<boolean>(SKIP_AUTH_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skipAuth) return true;

    const request = context.switchToHttp().getRequest();
    const authHeader: string | undefined = request.headers?.authorization;
    const bearerToken = authHeader?.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length)
      : null;
    const cookieToken = bearerToken ? null : this.sessionCookies.readTenant(request);
    const token = bearerToken ?? cookieToken;
    const terminal = request.gatewayTerminal;
    if (!token) {
      // A kitchen screen has no employee session: the gateway's credential plus the screen's
      // parentage (GatewayTerminalGuard) is its whole identity, and it is scoped from there.
      // PermissionGuard then limits it to a fixed permission set. A till (pos) always needs an
      // employee.
      if (terminal?.terminalType === 'kds') return true;
      this.metricsService.recordAuthFailure('jwt', 'missing_header');
      throw new UnauthorizedException('Missing access token');
    }

    const decoded = this.authTokenService.verifyAccessToken(token);
    if (!decoded) {
      this.metricsService.recordAuthFailure('jwt', 'invalid_token');
      throw new UnauthorizedException('Invalid or expired token');
    }

    // The terminal's tenant comes from stored rows, the employee's from the token. If they differ
    // the token belongs to another restaurant's employee, presented through this restaurant's
    // gateway: refuse it, with the same 401 as any other bad token. This has to be here, right
    // after the token is read and before request.tenantId is set from it, because that
    // assignment would overwrite whatever an earlier guard established.
    if (terminal && decoded.tenantId !== terminal.tenantId) {
      this.metricsService.recordAuthFailure('jwt', 'invalid_token');
      throw new UnauthorizedException('Invalid or expired token');
    }

    request.employeeId = decoded.employeeId;
    request.tenantId = decoded.tenantId;
    request.authMethod = bearerToken ? 'bearer' : 'cookie';
    request.jti = decoded.jti;
    // Undefined for every staff token; set only for a QR-guest session (see AccessTokenPayload).
    request.guestTableId = decoded.guestTableId;
    return true;
  }
}
