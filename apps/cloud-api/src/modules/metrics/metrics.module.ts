import { Global, Module } from '@nestjs/common';
import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';
import { MetricsMiddleware } from './metrics.middleware';

/**
 * `/metrics` port/path decision
 * ─────────────────────────────
 * apps/cloud-worker runs a bare `node:http` server on a dedicated
 * `HEALTH_PORT` (see apps/cloud-worker/src/health/index.ts) because it has
 * no other HTTP surface at all — that server exists purely so an
 * orchestrator can probe it.
 *
 * cloud-api is different: it already runs one NestJS HTTP server, and
 * main.ts already documents the precedent of NOT opening a second port for
 * a secondary concern (the KDS WebSocket gateway explicitly "shares this
 * same HTTP server/port rather than opening a separate port"). Standing up
 * a genuinely separate listener here would mean a second `http.Server`
 * bypassing Nest's request pipeline, a second published Docker port, and
 * changes to docker-compose.yml/Dockerfile.cloud-api/health checks across
 * the stack — real infrastructure surface for a single extra route.
 *
 * Decision: `/metrics` stays on cloud-api's main port, under the same
 * `/api/v1` prefix as the health endpoints, protected the same way
 * (`@SkipAuth()` + `@SkipTenancy()`). Defense-in-depth is achieved instead
 * at the reverse-proxy layer: production-deployment.md's Caddy/nginx
 * examples should keep `/api/v1/metrics` (like `/api/v1/health/*`) reachable
 * only from the internal network / scraper, not the public internet — see
 * docs/runbooks/production-deployment.md §2.
 */
@Global()
@Module({
  controllers: [MetricsController],
  providers: [MetricsService, MetricsMiddleware],
  exports: [MetricsService, MetricsMiddleware],
})
export class MetricsModule {}
