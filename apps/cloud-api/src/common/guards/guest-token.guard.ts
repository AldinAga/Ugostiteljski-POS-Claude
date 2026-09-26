import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { GUEST_ALLOWED_KEY } from './guest-allowed.decorator';

/**
 * Global containment for QR-guest session tokens. Registered in app.module.ts
 * directly after JwtAuthGuard, which is what sets `request.guestTableId`.
 *
 * The QR guest is a real employee of the tenant (QR-GUEST, role "QR Gost"), so
 * its token satisfies JwtAuthGuard and TenancyGuard, and PermissionGuard lets
 * through every route that has no @RequirePermission. Deny-by-default here is
 * what keeps that token on the handful of routes the guest menu needs: a route
 * accepts it only when marked @GuestAllowed().
 *
 * A separate guard rather than a branch in PermissionGuard because the two ask
 * different questions: PermissionGuard is "may this employee do X" and is
 * deliberately a no-op on unannotated routes; this is "is this token class
 * admitted at all", and must hold on exactly those unannotated routes. It also
 * refuses before TenancyGuard / subscription / module checks spend any work.
 *
 * Staff tokens never carry the claim and pass untouched. @SkipAuth routes never
 * run JwtAuthGuard, so the claim is never set there either.
 */
@Injectable()
export class GuestTokenGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    if (!request?.guestTableId) return true;

    const allowed = this.reflector.getAllAndOverride<boolean>(GUEST_ALLOWED_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (allowed) return true;

    throw new ForbiddenException('Gost nema pristup ovoj ruti.');
  }
}
