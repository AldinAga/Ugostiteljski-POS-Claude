import { Injectable, CanActivate, ExecutionContext, HttpException, HttpStatus } from '@nestjs/common';
import { EntitlementService } from './entitlement.service';

/**
 * Guard that asserts the tenant on the request has a valid
 * (non-expired, non-revoked) entitlement snapshot.
 *
 * Throws 402 Payment Required when the subscription is expired,
 * or 403 Forbidden when there is no entitlement at all.
 *
 * Expects req.tenantId to be set by the tenant middleware.
 */
@Injectable()
export class SubscriptionSnapshotGuard implements CanActivate {
  constructor(private readonly entitlementService: EntitlementService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const tenantId = request.tenantId ?? request.headers['x-tenant-id'];

    if (!tenantId) {
      throw new HttpException('Tenant context required for subscription check', HttpStatus.FORBIDDEN);
    }

    const snapshot = await this.entitlementService.getActiveSnapshotForTenant(tenantId);

    if (!snapshot) {
      throw new HttpException(
        { statusCode: HttpStatus.PAYMENT_REQUIRED, message: 'No active subscription. Subscription required.', code: 'no_entitlement' },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    const verify = await this.entitlementService.verifySnapshot({
      payload: snapshot.payload,
      signature: snapshot.signature,
    });

    if (!verify.valid) {
      const reason = verify.reason ?? 'Entitlement invalid';
      const code = reason.includes('expired') ? 'subscription_expired' : 'entitlement_invalid';
      throw new HttpException(
        {
          statusCode: HttpStatus.PAYMENT_REQUIRED,
          message: `Subscription access denied: ${reason}`,
          code,
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    // Attach to request for downstream use
    request.entitlementSnapshot = snapshot;
    return true;
  }
}
