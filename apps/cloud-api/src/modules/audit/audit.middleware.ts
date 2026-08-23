import { Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';

@Injectable()
export class AuditMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction) {
    // requestId for traceability
    (req as any).requestId = crypto.randomUUID();

    // correlationId from header or generate
    const correlationId = (req.headers['x-correlation-id'] as string) ?? crypto.randomUUID();
    (req as any).correlationId = correlationId;

    // Response header for client correlation
    res.setHeader('x-correlation-id', correlationId);
    res.setHeader('x-request-id', (req as any).requestId);

    next();
  }
}
