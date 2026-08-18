import type { FastifyInstance } from 'fastify';
import type { MetricsService } from '../components/metrics.service.js';

/**
 * Prometheus scrape endpoint for this Site Gateway instance (see MetricsService for why this
 * lives on the gateway itself rather than being reported up to cloud-api).
 *
 *   GET /metrics   Prometheus text-exposition format
 */
export function registerMetricsRoutes(gateway: FastifyInstance, metrics: MetricsService): void {
  gateway.get('/metrics', async (_request, reply) => {
    const body = await metrics.getMetricsText();
    reply.header('Content-Type', metrics.contentType);
    return reply.send(body);
  });
}
