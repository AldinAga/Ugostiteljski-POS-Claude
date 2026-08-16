import { Injectable, NestMiddleware, Logger } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';

@Injectable()
export class RequestLoggingMiddleware implements NestMiddleware {
  private readonly logger = new Logger('HTTP');

  use(req: Request, res: Response, next: NextFunction) {
    const startTime = Date.now();
    const { method, url } = req;
    const correlationId = req['correlationId'];

    res.on('finish', () => {
      const duration = Date.now() - startTime;
      const { statusCode } = res;

      const logMessage = `${method} ${url} ${statusCode} ${duration}ms`;
      const context = {
        correlationId,
        method,
        url,
        statusCode,
        duration,
      };

      if (statusCode >= 500) {
        this.logger.error(logMessage, context);
      } else if (statusCode >= 400) {
        this.logger.warn(logMessage, context);
      } else {
        this.logger.log(logMessage, context);
      }
    });

    next();
  }
}
