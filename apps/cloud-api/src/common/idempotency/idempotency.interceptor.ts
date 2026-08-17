import { CallHandler, ExecutionContext, Injectable, NestInterceptor, BadRequestException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable, from, of } from 'rxjs';
import { switchMap } from 'rxjs/operators';
import { IdempotencyService } from './idempotency.service';
import { IDEMPOTENT_KEY, IDEMPOTENT_COMMAND_TYPE_KEY } from './idempotency.decorator';
import { MetricsService } from '../../modules/metrics/metrics.service';

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly idempotencyService: IdempotencyService,
    private readonly metricsService: MetricsService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const isIdempotent = this.reflector.get<boolean>(IDEMPOTENT_KEY, context.getHandler());
    if (!isIdempotent) return next.handle();

    const commandType = this.reflector.get<string>(IDEMPOTENT_COMMAND_TYPE_KEY, context.getHandler());
    const request = context.switchToHttp().getRequest();
    const idempotencyKey = request.headers['idempotency-key'];
    if (!idempotencyKey) {
      throw new BadRequestException('Idempotency-Key header is required for this operation');
    }

    const tenantId = request.tenantId;
    const requestHash = this.idempotencyService.hashRequestBody(request.body);

    return from(this.idempotencyService.checkAndReserve(tenantId, idempotencyKey, commandType, requestHash)).pipe(
      switchMap((result) => {
        if (result.cached) {
          // Client retried a request with the same Idempotency-Key —
          // operationally useful signal (retry storms, flaky clients,
          // double-click UI bugs).
          this.metricsService.recordIdempotencyReplay(commandType);
          return of(result.cached.body);
        }
        return next.handle().pipe(
          // Must await the DB write before letting the response go out — a
          // fire-and-forget write here leaves a window where a fast
          // duplicate request (the exact double-click scenario this
          // interceptor exists to prevent) can see responseStatus still
          // null and re-execute the handler instead of getting the cached
          // response.
          switchMap((responseBody) =>
            from(this.idempotencyService.storeResponse(tenantId, idempotencyKey, 200, responseBody)).pipe(
              switchMap(() => of(responseBody)),
            ),
          ),
        );
      }),
    );
  }
}
