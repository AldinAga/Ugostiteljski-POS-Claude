import { Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { trace } from '@opentelemetry/api';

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

    // Best-effort: attach the correlation ID to the active span (if
    // tracing is enabled — see src/tracing.ts) so logs and traces can be
    // cross-referenced. `trace.getActiveSpan()` is always safe to call —
    // with no SDK started it returns undefined via OTel's no-op API, so
    // this is inert when OTEL_EXPORTER_OTLP_ENDPOINT is unset.
    trace.getActiveSpan()?.setAttribute('correlation.id', correlationId);

    next();
  }
}
