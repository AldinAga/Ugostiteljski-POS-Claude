import { Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { MetricsService } from './metrics.service';

/**
 * Records the HTTP request duration histogram for every request.
 *
 * Implemented as Express middleware (mounted via `consumer.forRoutes('*')`
 * in AppModule, alongside CorrelationIdMiddleware/RequestLoggingMiddleware)
 * rather than a Nest interceptor, because middleware sees every response —
 * including ones an interceptor never would:
 *   - 401/403 rejections thrown by guards (JwtAuthGuard, TenancyGuard, ...)
 *     run BEFORE Nest's interceptor chain, so an interceptor-based approach
 *     would silently miss all auth-failure and permission-failure requests.
 *   - 404s for URLs that never match a controller route.
 * Hooking `res.on('finish')` — the same pattern RequestLoggingMiddleware
 * already uses — guarantees a duration sample for the full HTTP surface,
 * which is what an operational request-duration metric needs to be useful.
 *
 * Kept as its own middleware (not merged into RequestLoggingMiddleware) to
 * keep single responsibility: one file logs, this one records metrics. Both
 * hook the same `res.on('finish')` event independently at negligible cost.
 */
@Injectable()
export class MetricsMiddleware implements NestMiddleware {
  constructor(private readonly metricsService: MetricsService) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const startedAt = process.hrtime.bigint();

    res.on('finish', () => {
      const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
      const route = this.resolveRouteLabel(req);
      this.metricsService.observeHttpRequest(req.method, route, res.statusCode, durationSeconds);
    });

    next();
  }

  /**
   * Prefer the matched route pattern (e.g. "/orders/:id") over the raw URL
   * to keep the `route` label's cardinality bounded — the raw URL can
   * contain arbitrary IDs. `req.route` is populated by Express's router by
   * the time `res.on('finish')` fires (after the handler has run), even
   * though it isn't set yet when this middleware's `use()` runs.
   */
  private resolveRouteLabel(req: Request): string {
    const routePath = (req as any).route?.path as string | undefined;
    if (!routePath) {
      // No matched route (e.g. 404, or rejected before routing) — avoid
      // unbounded cardinality by not using the raw URL.
      return 'unmatched';
    }
    const baseUrl = req.baseUrl || '';
    return `${baseUrl}${routePath}` || '/';
  }
}
