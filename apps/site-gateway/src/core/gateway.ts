import Fastify from 'fastify';
import type { FastifyError, FastifyInstance } from 'fastify';
import type { Config } from '../config/index.js';
import type { MetricsService } from '../components/metrics.service.js';
import { registerHttpMetrics } from '../components/http-metrics.js';
import { redactUrl } from './logger.js';
import { trackRouteHandlers } from './in-flight.js';

/**
 * Validator options shared by the real gateway and by route tests, so a schema behaves
 * identically in both.
 *
 * `removeAdditional: false` overrides Fastify's default, which SILENTLY STRIPS properties not
 * named in the schema. Stripping is safe but mute: a client that sends `tenant_id` instead of
 * `tenantId`, or that tries to smuggle a field a handler used to trust, gets a 200 and no
 * signal. Combined with `additionalProperties: false` on every body schema, an unexpected
 * field is now a 400 -- the request is rejected before the handler, and before any write.
 */
export const GATEWAY_AJV_OPTIONS = {
  removeAdditional: false,
} as const;

/**
 * `metrics` is optional so route-level tests can build a bare instance, but production (`main.ts`)
 * always passes it. It is taken here rather than wired in `main.ts` so the request-duration
 * `onRequest` hook is registered FIRST on the instance -- before the default-deny device-auth
 * hook and before hard-lock -- which is what makes 401/423 rejections show up in
 * `http_request_duration_seconds`. See components/http-metrics.ts for the full rationale.
 */
export function createGateway(
  config: Config,
  logger: any,
  metrics?: MetricsService
): FastifyInstance {
  const gateway = Fastify({
    logger: false, // We use our own logger
    genReqId: () => crypto.randomUUID(),
    requestIdHeader: 'x-request-id',
    ajv: { customOptions: { ...GATEWAY_AJV_OPTIONS } },
  });

  // Before any route: the shutdown keeps the database open until running handlers settled.
  trackRouteHandlers(gateway);

  if (metrics) {
    registerHttpMetrics(gateway, metrics);
  }

  // Add correlation ID middleware
  gateway.addHook('onRequest', async (request, reply) => {
    const correlationId = (request.headers['x-correlation-id'] as string) || crypto.randomUUID();
    request.headers['x-correlation-id'] = correlationId;
    reply.header('x-correlation-id', correlationId);
  });

  // Error handler
  gateway.setErrorHandler((error, request, reply) => {
    const correlationId = request.headers['x-correlation-id'] as string | undefined;
    const err = error as FastifyError;
    logger.error(
      {
        err,
        correlationId,
        requestId: request.id,
        // Never the raw URL: the KDS socket's single-use ticket rides in its query.
        url: redactUrl(request.url),
        method: request.method,
      },
      'Request error'
    );

    const statusCode = (error as FastifyError).statusCode || 500;

    reply.status(statusCode).send({
      error: {
        message: statusCode === 500 ? 'Internal Server Error' : err.message,
        code: (err as any).code || 'INTERNAL_ERROR',
        correlationId,
      },
    });
  });

  return gateway;
}
