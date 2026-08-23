import type { FastifyError, FastifyInstance } from 'fastify';

export class AppError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public code: string = 'APP_ERROR'
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export class NotFoundError extends AppError {
  constructor(resource: string) {
    super(404, `${resource} not found`, 'NOT_FOUND');
  }
}

export class ValidationError extends AppError {
  constructor(message: string) {
    super(400, message, 'VALIDATION_ERROR');
  }
}

export class ConflictError extends AppError {
  constructor(message: string) {
    super(409, message, 'CONFLICT');
  }
}

export function setupErrorHandling(gateway: FastifyInstance): void {
  gateway.setErrorHandler((error: FastifyError | Error, request, reply) => {
    const correlationId = request.headers['x-correlation-id'] as string;

    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({
        error: {
          message: error.message,
          code: error.code,
          correlationId,
        },
      });
    }

    // Fastify validation errors
    if ('validation' in error && error.validation) {
      return reply.status(400).send({
        error: {
          message: 'Validation error',
          code: 'VALIDATION_ERROR',
          details: error.validation,
          correlationId,
        },
      });
    }

    // Unknown error - log and return generic message
    request.log.error({ err: error, correlationId }, 'Unhandled error');

    return reply.status(500).send({
      error: {
        message: 'Internal Server Error',
        code: 'INTERNAL_ERROR',
        correlationId,
      },
    });
  });
}
