import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';

declare global {
  namespace Express {
    interface Request {
      correlationId: string;
    }
  }
}

export interface ErrorEnvelope {
  statusCode: number;
  message: string | string[];
  error: string;
  correlationId?: string;
  timestamp: string;
  path: string;
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger('ErrorFilter');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    let statusCode = HttpStatus.INTERNAL_SERVER_ERROR;
    let message = 'Internal server error';
    let error = 'Internal Server Error';

    if (exception instanceof HttpException) {
      statusCode = exception.getStatus();
      const exceptionResponse = exception.getResponse();

      if (typeof exceptionResponse === 'string') {
        message = exceptionResponse;
        error = exception.name;
      } else if (typeof exceptionResponse === 'object') {
        message = (exceptionResponse as any).message || message;
        error = (exceptionResponse as any).error || error;
      }
    } else if (exception instanceof Error) {
      // Deliberately do NOT echo `exception.message` to the client. Raw
      // messages from the Postgres driver and other internals leak schema,
      // table, index and constraint names (e.g. 'duplicate key value
      // violates unique constraint "idempotency_keys_tenant_key_idx"').
      // Only HttpException messages are intended for clients; everything
      // else stays server-side and the caller gets the generic envelope
      // plus the correlationId needed to find the real error in the logs.
      //
      // `exception` (not `exception.stack`) is passed as the second argument
      // on purpose. Nest's contract is `error(message, stack?, context?)` and
      // a bare stack string is still handled correctly by PinoLoggerService,
      // but passing the Error itself additionally preserves its `name` and any
      // properties a driver attached (Postgres `code`, `constraint`, …) as
      // structured, queryable fields under `err`. The correlationId is emitted
      // alongside so the log record joins to the envelope the caller received.
      this.logger.error(`${exception.name}: ${exception.message}`, exception, {
        correlationId: request['correlationId'],
        method: request.method,
        statusCode,
      });
    } else {
      this.logger.error(`Non-Error exception thrown: ${String(exception)}`, {
        correlationId: request['correlationId'],
        method: request.method,
        statusCode,
      });
    }

    const errorEnvelope: ErrorEnvelope = {
      statusCode,
      message,
      error,
      correlationId: request['correlationId'],
      timestamp: new Date().toISOString(),
      path: request.url,
    };

    response.status(statusCode).json(errorEnvelope);
  }
}
