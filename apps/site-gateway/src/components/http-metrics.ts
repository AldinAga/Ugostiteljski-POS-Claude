import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { MetricsService } from './metrics.service.js';

/**
 * HTTP request instrumentation for the Site Gateway.
 *
 * WHY
 * ---
 * `infrastructure/monitoring/prometheus/alerts.yml` carries `HighRequestLatency` and
 * `HighErrorRate`, both written against `http_request_duration_seconds`. Until this hook existed
 * the gateway emitted only outbox/print/fiscal gauges, so those two rules had NO DATA for
 * `service="site-gateway"` -- they did not error and did not false-alarm, they were simply blind
 * on the one box that is the single point of failure for ordering, printing and fiscalization at
 * a location. The rules are the contract; this file makes the gateway fit them rather than the
 * other way round.
 *
 * HOOK ORDERING
 * -------------
 * `onRequest` hooks run in registration order, and this one is registered inside `createGateway`,
 * i.e. BEFORE the root device-auth hook (`core/device-auth.ts`, wired in `main.ts` immediately
 * after `createGateway`). That ordering is deliberate, for two reasons:
 *
 *   1. The timer starts before authentication runs, so the measured duration includes the auth
 *      work (a SHA-256 + a `device` row lookup). Auth is on the critical path of every request
 *      and an auth slowdown is exactly the kind of latency an operator needs to see.
 *   2. `onResponse` fires for replies short-circuited from an earlier `onRequest` hook, so a
 *      request rejected 401 by device-auth is still observed. That is intentional: a 401 IS a
 *      request -- it consumed a socket, a route match and a DB read -- and a location whose
 *      terminals suddenly all fail auth (revoked device, botched re-pair, clock skew on a proxy)
 *      shows up here as a spike in `status_code="401"` traffic. Excluding rejected requests would
 *      hide a real, common, restaurant-floor outage mode. Note that 401s do not trip
 *      `HighErrorRate`, which matches `status_code=~"5.."` only -- so counting them cannot cause
 *      a false page; it only makes the denominator honest.
 *
 * CARDINALITY
 * -----------
 * The `route` label is taken from Fastify's MATCHED ROUTE PATTERN (`request.routeOptions.url`,
 * e.g. `/orders/:id/payments`), never from `request.url`. The raw URL carries concrete ids --
 * `/orders/9f1c.../payments` would mint a brand-new time series, with a full 11-bucket histogram
 * behind it, for every order the restaurant has ever taken. This process runs on modest cafe
 * hardware with no memory headroom, and Prometheus cardinality is unbounded-by-construction
 * there: it would grow forever and never be reclaimed. With the pattern, the series count is
 * bounded by (registered routes x methods x observed status codes), which is a fixed, small
 * number known at build time. Requests that matched no route (404s) are bucketed under the
 * constant `unmatched` for the same reason -- cloud-api's `MetricsMiddleware.resolveRouteLabel`
 * uses the identical fallback string.
 *
 * PRIVACY
 * -------
 * `GET /metrics` is deliberately unauthenticated (device-auth exempts it; hard-lock allows it
 * through) because a Prometheus scraper holds no pairing credential. Everything added here is
 * therefore aggregate-only and route-shaped: method, static route pattern, status code. No
 * tenant id, no device id, no location id, no order id, no amounts -- consistent with the
 * residual-risk note in `core/device-auth.ts`'s EXEMPT_ROUTES.
 */

declare module 'fastify' {
  interface FastifyRequest {
    /** hrtime at onRequest; read by the onResponse observer. Set only by registerHttpMetrics. */
    metricsStartedAt?: bigint;
  }
}

/** Constant used when no route matched (404 / rejected before routing). Matches cloud-api. */
export const UNMATCHED_ROUTE_LABEL = 'unmatched';

/**
 * Resolves the low-cardinality `route` label for a request.
 *
 * `request.routeOptions.url` is Fastify's registered route pattern with parameters left as
 * placeholders (`/orders/:id`), which is what keeps the label bounded. It is already populated by
 * the time root `onRequest` hooks run, and certainly by `onResponse`.
 */
export function resolveRouteLabel(request: FastifyRequest): string {
  const pattern = request.routeOptions?.url;
  // NEVER fall back to `request.url` here: that is the concrete URL, ids and all, and using it
  // would make this label unbounded (see CARDINALITY above).
  return typeof pattern === 'string' && pattern.length > 0 ? pattern : UNMATCHED_ROUTE_LABEL;
}

/**
 * Installs the request-duration hooks. Registered from `createGateway` so that it is the FIRST
 * `onRequest` hook on the instance -- see HOOK ORDERING above.
 */
export function registerHttpMetrics(gateway: FastifyInstance, metrics: MetricsService): void {
  gateway.addHook('onRequest', async (request: FastifyRequest) => {
    request.metricsStartedAt = process.hrtime.bigint();
  });

  gateway.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
    const startedAt = request.metricsStartedAt;
    // Defensive: a reply produced without this instance's onRequest hook having run (e.g. a
    // malformed request rejected by the HTTP parser) has no start time. Skip rather than record
    // a bogus duration.
    if (startedAt === undefined) return;

    const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
    metrics.observeHttpRequest(
      (request.method ?? 'GET').toUpperCase(),
      resolveRouteLabel(request),
      reply.statusCode,
      durationSeconds
    );
  });
}
