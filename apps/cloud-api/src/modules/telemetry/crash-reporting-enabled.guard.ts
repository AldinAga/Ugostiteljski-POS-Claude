/**
 * Route-level feature gate for POST /api/v1/telemetry/crash.
 *
 * PLAN.md B2/C3: "The route must be disabled by default... enabled only when
 * BOTH [enable preconditions] hold" (see docs/crash-reporting.md). This guard
 * is the mechanism: the controller/module are always registered (so the
 * route is real, documented in Swagger, and its DTO/throttle/body-limit code
 * paths are exercised by tests without an env var), but every request 404s
 * until CRASH_REPORTING_ENABLED=true.
 *
 * 404, not 503: docs/crash-reporting.md's own client contract already
 * documents "any 4xx (incl. 404 = not implemented) => settled, dropped, no
 * retry" — a 404 while disabled is indistinguishable, from the client's
 * point of view, from the route genuinely not existing yet, which is exactly
 * the safe behaviour the client was built for BEFORE this route shipped. A
 * 503 would instead tell the client this is transient and worth queuing
 * and retrying forever, which is wrong for "this deployment has chosen not
 * to turn this on" — that is a permanent-for-this-deployment answer, not a
 * transient failure.
 *
 * Runs first in this route's guard chain (before the throttle guard) so a
 * disabled deployment does not spend rate-limit budget on requests it is
 * going to reject anyway.
 */
import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class CrashReportingEnabledGuard implements CanActivate {
  constructor(private readonly configService: ConfigService) {}

  canActivate(_context: ExecutionContext): boolean {
    const enabled = this.configService.get<boolean>('crashReporting.enabled');
    if (!enabled) {
      throw new NotFoundException();
    }
    return true;
  }
}
