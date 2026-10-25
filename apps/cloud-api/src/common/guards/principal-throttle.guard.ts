import {
  CanActivate,
  ExecutionContext,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ThrottlerException } from '@nestjs/throttler';

export const PRINCIPAL_THROTTLE_KEY = 'principalThrottle';

/**
 * The request properties an authentication guard may set to an authenticated principal. This is
 * a closed list on purpose: the bucket is only ever keyed on the `id` of one of these, never on
 * a header or a body field, so an unauthenticated caller can neither empty someone else's bucket
 * nor mint new buckets by rotating a value.
 */
export type ThrottlePrincipal = 'gateway' | 'terminal' | 'authDevice';

export interface PrincipalThrottleOptions {
  principal: ThrottlePrincipal;
  limit: number;
  ttl: number;
}

/**
 * Per-authenticated-principal rate limit for a route. Use together with the authentication guard
 * that sets the principal, listed BEFORE PrincipalThrottleGuard:
 *
 *   @UseGuards(GatewayDeviceAuthGuard, PrincipalThrottleGuard)
 *   @PrincipalThrottle({ principal: 'gateway', limit: 10, ttl: 60_000 })
 *
 * Do not also put @Throttle on the route: that would re-limit the route per IP at the same
 * number. The global per-IP ThrottlerGuard keeps running first and unchanged, so an
 * unauthenticated flood is still capped per IP and never reaches a principal's bucket.
 */
export const PrincipalThrottle = (options: PrincipalThrottleOptions) =>
  SetMetadata(PRINCIPAL_THROTTLE_KEY, options);

interface Window {
  count: number;
  resetAt: number;
}

/**
 * Self-contained fixed-window counter, same approach and same documented limitation as
 * crash-throttle.guard.ts: process-local memory, so with N replicas the ceiling is N x the limit
 * and a restart resets it. Not built on ThrottlerStorage so it needs no module wiring.
 */
@Injectable()
export class PrincipalThrottleGuard implements CanActivate {
  private readonly windows = new Map<string, Window>();

  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const options = this.reflector.getAllAndOverride<PrincipalThrottleOptions | undefined>(
      PRINCIPAL_THROTTLE_KEY,
      [context.getHandler(), context.getClass()]
    );
    if (!options) {
      // A route listing this guard without saying how much is a wiring mistake; failing open
      // would silently remove the limit.
      throw new Error('PrincipalThrottleGuard used on a route without @PrincipalThrottle()');
    }

    const request = context.switchToHttp().getRequest();
    const id: unknown = request[options.principal]?.id;
    if (typeof id !== 'string' || !id) {
      // The authentication guard did not run first (or did not authenticate). Refuse without
      // touching any bucket.
      throw new UnauthorizedException('Invalid device credential');
    }

    const now = Date.now();
    const key = `${context.getClass().name}.${context.getHandler().name}:${options.principal}:${id}`;
    let window = this.windows.get(key);
    if (!window || window.resetAt <= now) {
      this.prune(now);
      window = { count: 0, resetAt: now + options.ttl };
      this.windows.set(key, window);
    }
    window.count += 1;

    if (window.count > options.limit) {
      const response = context.switchToHttp().getResponse();
      response?.header?.('Retry-After', String(Math.ceil((window.resetAt - now) / 1000)));
      throw new ThrottlerException();
    }
    return true;
  }

  private prune(now: number): void {
    if (this.windows.size < 1000) return;
    for (const [key, w] of this.windows) if (w.resetAt <= now) this.windows.delete(key);
  }
}
