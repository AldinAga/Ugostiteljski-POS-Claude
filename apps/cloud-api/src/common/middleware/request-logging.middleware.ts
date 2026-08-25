import { Injectable, NestMiddleware, Logger } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { redactText } from '../logging/redaction';

/**
 * The set of fields this middleware is allowed to put in the access log.
 *
 * This type IS the allowlist — the primary secret-leak control described in
 * redaction.ts. The middleware reads exactly these off the request and nothing
 * else: no `req.headers` (so no `authorization`, no `x-device-credential`, no
 * `x-webhook-signature`, no `cookie`), no `req.body` (so no login PIN, no MFA
 * secret, no webhook payload), no `req.user`. A future header cannot leak
 * through here by default; adding one is a deliberate edit to this type.
 */
export interface HttpAccessLogFields {
  correlationId?: string;
  method: string;
  /** Request URL with any secret-shaped query parameter stripped. */
  path: string;
  statusCode: number;
  durationMs: number;
}

@Injectable()
export class RequestLoggingMiddleware implements NestMiddleware {
  private readonly logger = new Logger('HTTP');

  use(req: Request, res: Response, next: NextFunction) {
    const startTime = Date.now();
    const { method, url } = req;
    const correlationId = req['correlationId'];

    res.on('finish', () => {
      const durationMs = Date.now() - startTime;
      const { statusCode } = res;

      // The KDS WebSocket handshake carries its token in the query string (see
      // the note in main.ts), and presigned object-storage callbacks carry a
      // signature there. Neither may reach the log.
      const path = redactText(url);

      const fields: HttpAccessLogFields = {
        correlationId,
        method,
        path,
        statusCode,
        durationMs,
      };
      const message = `${method} ${path} ${statusCode} ${durationMs}ms`;

      // NOTE ON THE `error` CALL BELOW. Nest's contract is
      // `error(message, stack?: string, context?: string)` — the second
      // positional argument is a string STACK TRACE. This middleware used to
      // pass `fields` there, which coerced the object into the stack slot:
      // the fields became an unqueryable `[object Object]` and the slot meant
      // for a real stack was consumed. PinoLoggerService now merges any
      // non-string argument as structured top-level fields instead (and there
      // is no stack to report here — this is an access log, not an error
      // handler; the exception's stack is logged by ErrorFilter).
      if (statusCode >= 500) {
        this.logger.error(message, fields);
      } else if (statusCode >= 400) {
        this.logger.warn(message, fields);
      } else {
        this.logger.log(message, fields);
      }
    });

    next();
  }
}
