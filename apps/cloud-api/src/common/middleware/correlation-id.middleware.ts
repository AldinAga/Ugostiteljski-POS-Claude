import { Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { v4 as uuidv4 } from 'uuid';

declare global {
  namespace Express {
    interface Request {
      correlationId: string;
    }
  }
}

@Injectable()
export class CorrelationIdMiddleware implements NestMiddleware {
  private readonly CORRELATION_HEADER = 'x-correlation-id';

  use(req: Request, res: Response, next: NextFunction) {
    const correlationId = (req.headers[this.CORRELATION_HEADER] as string) || uuidv4();

    req.correlationId = correlationId;
    res.setHeader(this.CORRELATION_HEADER, correlationId);

    next();
  }
}
