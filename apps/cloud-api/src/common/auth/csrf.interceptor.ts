import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import type { Request } from 'express';
import type { Observable } from 'rxjs';
import { CsrfService } from './csrf.service';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

@Injectable()
export class CsrfInterceptor implements NestInterceptor {
  constructor(private readonly csrfService: CsrfService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();

    const request = context
      .switchToHttp()
      .getRequest<Request & { authMethod?: string; jti?: string }>();
    if (!SAFE_METHODS.has(request.method) && request.authMethod === 'cookie') {
      if (!request.jti) {
        // A cookie-authenticated request can only be created from a verified
        // access token. Missing session identity is therefore invalid CSRF.
        this.csrfService.assertRequest(request, '');
      } else {
        this.csrfService.assertRequest(request, request.jti);
      }
    }

    return next.handle();
  }
}
