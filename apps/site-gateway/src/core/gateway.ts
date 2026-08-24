import Fastify from 'fastify';
import type { FastifyError, FastifyInstance } from 'fastify';
import type { Config } from '../config/index.js';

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

export function createGateway(config: Config, logger: any): FastifyInstance {
  const gateway = Fastify({
    logger: false, // We use our own logger
    genReqId: () => crypto.randomUUID(),
    requestIdHeader: 'x-request-id',
    ajv: { customOptions: { ...GATEWAY_AJV_OPTIONS } },
  });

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
        url: request.url,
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
