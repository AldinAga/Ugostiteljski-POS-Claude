import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ALLOW_API_KEY_KEY, REJECT_API_KEY_KEY, SKIP_AUTH_KEY } from './jwt-auth.decorator';
import { MCP_KEY_PREFIX, McpKeyService } from '../../modules/auth/mcp-key.service';
import { AuthTokenService } from '../../modules/auth/auth-token.service';
import { SessionFreshnessService } from '../../modules/auth/session-freshness.service';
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
    private readonly sessionCookies: SessionCookieService,
    // Optional so a module assembled without it fails closed (every mk_ key is refused).
    @Optional() private readonly mcpKeys?: McpKeyService,
    // Optional so the guard-level specs and e2e doubles that build it by hand keep working; the
    // real module always provides it (see the wiring test in session-freshness.spec.ts).
    @Optional() private readonly sessions?: SessionFreshnessService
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

    if (bearerToken?.startsWith(MCP_KEY_PREFIX)) {
      return this.authenticateApiKey(context, request, bearerToken);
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

    // A token issued before the employee's last PIN, role or active-flag change is a session that
    // change was meant to end (a stolen token must not outlive a reset). QR-guest tokens carry no
    // staff credentials, and KDS or gateway terminals authenticate with their own credential, not
    // an access token. Same 401 as any other bad token, so nothing reveals why.
    if (
      this.sessions &&
      !decoded.guestTableId &&
      (await this.sessions.isStale(decoded.tenantId, decoded.employeeId, decoded.iat))
    ) {
      this.metricsService.recordAuthFailure('jwt', 'invalid_token');
      throw new UnauthorizedException('Invalid or expired token');
    }

    request.employeeId = decoded.employeeId;
    request.tenantId = decoded.tenantId;
    request.authMethod = bearerToken ? 'bearer' : 'cookie';
    request.jti = decoded.jti;
    request.tokenIssuedAt = decoded.iat;
    // Undefined for every staff token; set only for a QR-guest session (see AccessTokenPayload).
    request.guestTableId = decoded.guestTableId;
    return true;
  }

  /**
   * Automation key (MCP). Tenant and employee come from the stored key row, never from the request;
   * the guards after this one (tenancy, licence, module, permission) then treat it like that
   * employee. A key is not a cookie session, so CSRF does not apply to it (authMethod 'mcp').
   */
  private async authenticateApiKey(
    context: ExecutionContext,
    request: any,
    key: string
  ): Promise<boolean> {
    const principal = this.mcpKeys ? await this.mcpKeys.authenticate(key) : null;
    const terminal = request.gatewayTerminal;
    if (!principal || (terminal && principal.tenantId !== terminal.tenantId)) {
      this.metricsService.recordAuthFailure('jwt', 'invalid_token');
      throw new UnauthorizedException('Invalid or expired token');
    }
    const rejected = this.reflector.getAllAndOverride<boolean>(REJECT_API_KEY_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (rejected) throw new ForbiddenException('Automation keys cannot call this route');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      if (principal.scope === 'read') {
        throw new ForbiddenException('This automation key is read-only');
      }
      // Closed by default: only routes someone marked @AllowApiKey can be changed by a key.
      const allowed = this.reflector.getAllAndOverride<boolean>(ALLOW_API_KEY_KEY, [
        context.getHandler(),
        context.getClass(),
      ]);
      if (!allowed) {
        throw new ForbiddenException('Automation keys cannot call this route');
      }
    }

    request.employeeId = principal.employeeId;
    request.tenantId = principal.tenantId;
    request.authMethod = 'mcp';
    // Audit rows say who acted and that it was automation, not a person at a till.
    request.actorType = 'integration';
    request.actorId = principal.employeeId;
    request.auditMetadata = { via: 'mcp', keyId: principal.keyId };
    return true;
  }
}
