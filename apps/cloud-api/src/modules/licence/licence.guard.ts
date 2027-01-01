import {
  Injectable,
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SKIP_AUTH_KEY } from '../../common/guards/jwt-auth.decorator';
import { ALLOW_LAPSED_LICENCE_KEY } from '../../common/guards/lapsed-licence.decorator';
import { ALLOW_BLOCKED_LICENCE_KEY } from '../../common/guards/blocked-licence.decorator';
import {
  ALLOW_STORNO_LICENCE_KEY,
  STORNO_ALLOWED_REASONS,
} from '../../common/guards/storno-licence.decorator';
import { LicenceStateService } from './licence-state.service';
import { guestLicenceRefusal, guestLockedOut, licenceRefusal } from './licence-refusal';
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

    // The till set (@AllowBlockedLicence) is for staff settling an open bill. A QR guest token
    // never gets it: under a block or no licence the guest is refused everywhere, with no reason.
    // A genuine expiry still lets the guest read the menu.
    if (request.guestTableId && guestLockedOut(licence)) throw guestLicenceRefusal();

    if (licence.state === 'NONE') {
      // A cancelled subscription arrives as the parent's 'none': it is a block like a suspension,
      // so the till set may still settle open bills. A tenant with no row at all (never licensed)
      // has nothing open and stays locked.
      const blockedOk =
        licence.parentNone === true &&
        this.reflector.get<boolean>(ALLOW_BLOCKED_LICENCE_KEY, context.getHandler()) === true;
      if (!blockedOk) throw licenceRefusal(licence);
      request.licence = licence;
      return true;
    }
    if (licence.state === 'EXPIRED') {
      // Read/finish routes carry @AllowLapsedLicence: the kitchen and the till keep seeing (and
      // finishing) what was opened while the licence was valid. NONE never gets here: a
      // restaurant that never had a licence has nothing to finish.
      // Handler only: a marker on a class would open every route of the controller.
      const lapsedOk = this.reflector.get<boolean>(ALLOW_LAPSED_LICENCE_KEY, context.getHandler());
      // Suspended, revoked and cancelled are also "EXPIRED" to the UIs but are blocks, not an expiry:
      // only the owner-approved till set (@AllowBlockedLicence: see and pay an open bill) opens
      // for them.
      const blockedOk = this.reflector.get<boolean>(
        ALLOW_BLOCKED_LICENCE_KEY,
        context.getHandler()
      );
      // Storno of an issued fiscal receipt (owner, 2026-12-28): expired and suspended only.
      const stornoOk =
        this.reflector.get<boolean>(ALLOW_STORNO_LICENCE_KEY, context.getHandler()) === true &&
        STORNO_ALLOWED_REASONS.has(licence.reason ?? '');
      if (blockedOk || stornoOk || (lapsedOk && licence.lapsedReadable === true)) {
        request.licence = licence;
        return true;
      }
      throw licenceRefusal(licence);
    }
    request.licence = licence;
    return true;
  }
}
