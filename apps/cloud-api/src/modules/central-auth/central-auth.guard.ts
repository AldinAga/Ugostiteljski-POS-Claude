import { Injectable, CanActivate, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { CentralAuthService } from './central-auth.service';
import { MetricsService } from '../metrics/metrics.service';
import { SessionCookieService } from '../../common/auth';

/**
 * Local (not global) guard for the central-admin identity space. Controllers under
 * /central/* apply @SkipTenancy() + @SkipAuth() to bypass the tenant-scoped global guard
 * chain entirely (TenancyGuard/JwtAuthGuard/SubscriptionSnapshotGuard/ModuleGuard/
 * PermissionGuard all assume a tenant employee, which a central admin is not), then apply
 * @UseGuards(CentralAuthGuard) themselves for real authentication.
 */
@Injectable()
export class CentralAuthGuard implements CanActivate {
  constructor(
    private readonly centralAuthService: CentralAuthService,
    private readonly metricsService: MetricsService,
    private readonly sessionCookies: SessionCookieService
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const authHeader: string | undefined = request.headers?.authorization;
    const bearerToken = authHeader?.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length)
      : null;
    const cookieToken = bearerToken ? null : this.sessionCookies.readCentral(request);
    const token = bearerToken ?? cookieToken;
    if (!token) {
      this.metricsService.recordAuthFailure('central_admin', 'missing_header');
      throw new UnauthorizedException('Missing central admin access token');
    }

    const decoded = this.centralAuthService.verifyToken(token);
    if (!decoded) {
      this.metricsService.recordAuthFailure('central_admin', 'invalid_token');
      throw new UnauthorizedException('Invalid or expired central admin token');
    }

    request.centralAdminId = decoded.centralAdminId;
    request.authMethod = bearerToken ? 'bearer' : 'cookie';
    request.jti = decoded.jti;
    return true;
  }
}
