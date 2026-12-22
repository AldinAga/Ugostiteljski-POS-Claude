import {
  Injectable,
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SKIP_AUTH_KEY } from '../../common/guards/jwt-auth.decorator';
import { LicenceStateService } from './licence-state.service';
import { SKIP_LICENCE_KEY } from './skip-licence.decorator';

/**
 * Hard lock on the licence Centralni admin granted this restaurant (tenant_licence_state).
 * Replaces SubscriptionSnapshotGuard in the global chain: same position, same refusal codes
 * (402 `subscription_expired` / `no_entitlement`), but the state is decided from the stored
 * parent verdict and the clock instead of a locally signed snapshot, and the code comes from
 * the state itself rather than from matching words in an error message.
 *
 * Reuses @SkipAuth()'s metadata as its allowlist: the routes that must work while locked out
 * (login, PIN verify, health) are the same ones that need no licence.
 */
@Injectable()
export class LicenceGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly licenceState: LicenceStateService
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const skip = this.reflector.getAllAndOverride<boolean>(SKIP_AUTH_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skip) return true;

    const request = context.switchToHttp().getRequest();
    // Only the tenant JwtAuthGuard/TenancyGuard verified: a client-sent header must never pick
    // whose licence applies.
    const tenantId = request.tenantId;
    if (!tenantId) {
      throw new HttpException(
        'Tenant context required for subscription check',
        HttpStatus.FORBIDDEN
      );
    }

    // Authenticated routes that must still answer while locked (GET /licence/status). Checked
    // after the tenant so a future @SkipLicence + @SkipTenancy route is not left unguarded.
    const skipLicence = this.reflector.getAllAndOverride<boolean>(SKIP_LICENCE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skipLicence) return true;

    const licence = await this.licenceState.getForTenant(tenantId);

    if (licence.state === 'NONE') {
      throw new HttpException(
        {
          statusCode: HttpStatus.PAYMENT_REQUIRED,
          message: 'Nema aktivne licence. Pretplata je obavezna.',
          code: 'no_entitlement',
        },
        HttpStatus.PAYMENT_REQUIRED
      );
    }
    if (licence.state === 'EXPIRED') {
      // A genuine expiry keeps its code; a block by the parent (suspended/revoked/cancelled) gets its own,
      // so clients never promise a read-only view to a restaurant that is blocked.
      const blocked = licence.reason !== 'expired';
      throw new HttpException(
        {
          statusCode: HttpStatus.PAYMENT_REQUIRED,
          message: blocked ? 'Licenca je blokirana.' : 'Licenca je istekla.',
          code: blocked ? 'licence_blocked' : 'subscription_expired',
          reason: licence.reason ?? 'suspended',
        },
        HttpStatus.PAYMENT_REQUIRED
      );
    }

    request.licence = licence;
    return true;
  }
}
