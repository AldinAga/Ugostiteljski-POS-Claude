/**
 * Two stacked, route-scoped rate limiters for POST /api/v1/telemetry/crash.
 *
 * PLAN.md R4 point 1: Nest's `@nestjs/throttler` (ThrottlerGuard, used
 * globally in app.module.ts) is a FIXED WINDOW, not a token bucket, so
 * "burst 120 / sustained refill 10 per minute" cannot be expressed as one
 * limiter — a real bucket refills continuously; a fixed window resets all at
 * once. Two independent fixed windows approximate a bucket:
 *
 *   - `short`: 120 requests / 60s   — absorbs one legitimate reconnect drain.
 *     docs/crash-reporting.md + PLAN.md section A: the client queues up to
 *     20 reports offline and flushes on reconnect; a café sits behind one
 *     NAT address, so five tills recovering from one outage can legitimately
 *     burst ~100 requests from a single client IP in a short window.
 *   - `long`: 300 requests / 1h (~7,200/day) — caps a SUSTAINED sender far
 *     below the 144,000/day a flat 100/min limit would allow, without
 *     tripping on the legitimate burst above (120 in one minute is way under
 *     300/hour, but a sender doing that every minute for an hour would hit
 *     `long` long before accumulating 7,200 requests the naive way).
 *
 * Both windows must pass; either tripping returns 429 with `Retry-After` set
 * to that window's own reset time (seconds).
 *
 * Interaction with the GLOBAL limiter (app.module.ts's `ThrottlerModule` +
 * `APP_GUARD ThrottlerGuard`, 100 requests/60s per IP, named 'default'):
 * that guard still runs FIRST for every request on this route too — it is
 * registered as APP_GUARD, so Nest's guard chain executes it ahead of any
 * route-level `@UseGuards()`. This route is therefore protected by THREE
 * limits at once: global 100/60s, then (if that passes) this guard's
 * 120/60s and 300/1h. The global limit is actually the tightest of the
 * three in raw per-minute terms (100 < 120), so in practice the global
 * limiter trips before `short` ever would; `short`/`long` exist as this
 * route's OWN stated ceiling regardless of what the global default happens
 * to be configured to today, and `long` is the only one of the three that
 * bounds SUSTAINED-over-an-hour behaviour at all (100/60s sustained for an
 * hour is 6,000 requests — under `long`'s 7,200 — so `long` mostly matters
 * if the global limiter's number ever changes).
 *
 * This guard is deliberately NOT registered via a second
 * `ThrottlerModule.forRoot([...])` call: `ThrottlerModule` is `@Global()`
 * (see node_modules/@nestjs/throttler), so a second `forRoot()` would
 * re-provide `THROTTLER:MODULE_OPTIONS`/`ThrottlerStorageService` globally
 * and risk shadowing the app-wide 'default' throttler's own options/storage
 * — module resolution order for a second global registration is not
 * something to depend on. Nor is it added as a third named throttler
 * ('short'/'long') inside app.module.ts's existing `forRoot()` call: Nest's
 * `ThrottlerGuard` iterates every configured named throttler for every
 * route it guards, so adding 'short'/'long' there would silently apply
 * THESE limits to every other route in the app unless each of them added
 * `@SkipThrottle({ short: true, long: true })` — far more invasive than this
 * feature needs. Instead this is a small self-contained `CanActivate` with
 * its own in-memory counters, applied only via `@UseGuards()` on this one
 * controller.
 *
 * Storage is process-local (a plain `Map`, one process's memory) — same
 * documented limitation as the global throttler (no `storage:` configured
 * anywhere in this repo): with N replicas the real ceiling is N × these
 * limits, and every restart resets both windows to zero. This is one of the
 * two documented enable preconditions in docs/crash-reporting.md — the
 * route must not be turned on (CrashReportingEnabledGuard keeps it 404 by
 * default) unless the deployment satisfies one of the two options that doc
 * lays out.
 */
import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import type { Request, Response } from 'express';

interface Counter {
  count: number;
  resetAt: number;
}

/** Upper bound on distinct IPs tracked before an opportunistic sweep of
 * expired entries — keeps this guard's memory bounded without needing a
 * background timer. */
const SWEEP_THRESHOLD = 10_000;

export const CRASH_THROTTLE_SHORT_LIMIT = 120;
export const CRASH_THROTTLE_SHORT_TTL_MS = 60_000;
export const CRASH_THROTTLE_LONG_LIMIT = 300;
export const CRASH_THROTTLE_LONG_TTL_MS = 60 * 60_000;

@Injectable()
export class CrashThrottleGuard implements CanActivate {
  private readonly shortWindow = new Map<string, Counter>();
  private readonly longWindow = new Map<string, Counter>();

  canActivate(context: ExecutionContext): boolean {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();

    // Same tracker as the global guard (req.ip). No trusted-proxy config
    // exists in this repo (verified: no `app.set('trust proxy', ...)`, no
    // custom getTracker anywhere) — behind the documented reverse proxy this
    // may collapse many real clients into one bucket. See
    // docs/crash-reporting.md's enable preconditions.
    const ip = req.ip || 'unknown';
    const now = Date.now();

    const shortRetryAfterS = this.hit(
      this.shortWindow,
      ip,
      CRASH_THROTTLE_SHORT_LIMIT,
      CRASH_THROTTLE_SHORT_TTL_MS,
      now
    );
    const longRetryAfterS = this.hit(
      this.longWindow,
      ip,
      CRASH_THROTTLE_LONG_LIMIT,
      CRASH_THROTTLE_LONG_TTL_MS,
      now
    );

    const retryAfterS =
      shortRetryAfterS !== null && longRetryAfterS !== null
        ? Math.max(shortRetryAfterS, longRetryAfterS)
        : (shortRetryAfterS ?? longRetryAfterS);

    if (retryAfterS !== null) {
      res.setHeader('Retry-After', String(retryAfterS));
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: 'Too Many Requests',
          message: 'Rate limit exceeded for crash ingest',
        },
        HttpStatus.TOO_MANY_REQUESTS
      );
    }

    return true;
  }

  /** Increments the fixed-window counter for `key`. Returns null if under
   * the limit, or the number of whole seconds until the window resets if
   * this request pushed the count over the limit (the count IS still
   * incremented past the limit — a burst of 130 requests all get counted,
   * not just the 121st — so the caller cannot bypass the block by retrying
   * faster than the window resets). */
  private hit(
    store: Map<string, Counter>,
    key: string,
    limit: number,
    ttlMs: number,
    now: number
  ): number | null {
    if (store.size > SWEEP_THRESHOLD) this.sweep(store, now);

    const existing = store.get(key);
    if (!existing || existing.resetAt <= now) {
      store.set(key, { count: 1, resetAt: now + ttlMs });
      return null;
    }

    existing.count += 1;
    if (existing.count > limit) {
      return Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
    }
    return null;
  }

  private sweep(store: Map<string, Counter>, now: number): void {
    for (const [key, counter] of store) {
      if (counter.resetAt <= now) store.delete(key);
    }
  }
}
