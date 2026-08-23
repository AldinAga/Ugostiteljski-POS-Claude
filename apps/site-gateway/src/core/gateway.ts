import Fastify from 'fastify';
import type { FastifyError, FastifyInstance } from 'fastify';
import type { Config } from '../config/index.js';

export function createGateway(config: Config, logger: any): FastifyInstance {
  const gateway = Fastify({
    logger: false, // We use our own logger
    genReqId: () => crypto.randomUUID(),
    requestIdHeader: 'x-request-id',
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
