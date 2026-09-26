import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import type { AuthenticatedRequest } from './guest-principal';

interface Counter {
  count: number;
  resetAt: number;
}

interface GuestThrottleOptions {
  limit: number;
  ttlMs: number;
}

const GUEST_THROTTLE_KEY = 'guest_throttle';

/** Per-route override of the default limit/window for GuestRequestThrottleGuard. */
export function GuestThrottle(limit: number, ttlMs: number): MethodDecorator & ClassDecorator {
  return SetMetadata(GUEST_THROTTLE_KEY, { limit, ttlMs } satisfies GuestThrottleOptions);
}

/** Upper bound on distinct keys tracked before an opportunistic sweep -- same
 * bound as CrashThrottleGuard, for the same reason (bounded memory, no
 * background timer). */
const SWEEP_THRESHOLD = 10_000;
const DEFAULT_LIMIT = 30;
const DEFAULT_TTL_MS = 60_000;

/**
 * Per-guest-table rate limiter for the guest/requests routes.
 *
 * The GLOBAL ThrottlerGuard (app.module.ts, APP_GUARD, keyed by IP) still runs
 * first for every request, but GuestRequestsGuestController carries
 * `@SkipThrottle()` so that IP-keyed limit never applies to these two routes
 * -- a venue's guests all share one Wi-Fi NAT address, so an IP-keyed limit
 * would let one busy table's polling or button-mashing 429 every other
 * table's guests. This guard keys by (tenantId, guestTableId) instead, so
 * tables are limited independently regardless of shared IP.
 *
 * `guestTableId` is set by JwtAuthGuard, itself a global APP_GUARD that runs
 * before any controller-level guard (see app.module.ts's provider order), so
 * it is already on the request by the time this guard executes. If it is
 * somehow absent (a staff token reaching this route), the key falls back to
 * the request IP -- the request will still be rejected afterwards by
 * `requireGuestTable()` in the handler for the real reason (not a guest), so
 * this guard only needs a stable bucket key, not to enforce identity itself.
 */
@Injectable()
export class GuestRequestThrottleGuard implements CanActivate {
  private readonly windows = new Map<string, Counter>();

  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const options = this.reflector.getAllAndOverride<GuestThrottleOptions>(GUEST_THROTTLE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]) ?? { limit: DEFAULT_LIMIT, ttlMs: DEFAULT_TTL_MS };

    const http = context.switchToHttp();
    const req = http.getRequest<Request & AuthenticatedRequest>();
    const res = http.getResponse<Response>();

    const key = req.guestTableId
      ? `table:${req.tenantId}:${req.guestTableId}:${context.getHandler().name}`
      : `ip:${req.ip || 'unknown'}:${context.getHandler().name}`;

    const retryAfterS = this.hit(key, options.limit, options.ttlMs, Date.now());
    if (retryAfterS !== null) {
      res.setHeader('Retry-After', String(retryAfterS));
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: 'Too Many Requests',
          message: 'Previše zahteva, pokušajte ponovo kasnije.',
        },
        HttpStatus.TOO_MANY_REQUESTS
      );
    }
    return true;
  }

  /** Same fixed-window semantics as CrashThrottleGuard.hit(): the count keeps
   * incrementing past the limit so retrying faster than the window resets
   * cannot bypass the block. */
  private hit(key: string, limit: number, ttlMs: number, now: number): number | null {
    if (this.windows.size > SWEEP_THRESHOLD) this.sweep(now);

    const existing = this.windows.get(key);
    if (!existing || existing.resetAt <= now) {
      this.windows.set(key, { count: 1, resetAt: now + ttlMs });
      return null;
    }

    existing.count += 1;
    if (existing.count > limit) {
      return Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
    }
    return null;
  }

  private sweep(now: number): void {
    for (const [key, counter] of this.windows) {
      if (counter.resetAt <= now) this.windows.delete(key);
    }
  }
}
