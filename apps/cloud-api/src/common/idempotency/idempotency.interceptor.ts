import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  BadRequestException,
} from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { Observable, from, of } from 'rxjs';
import { catchError, switchMap } from 'rxjs/operators';
import { throwError } from 'rxjs';
import { IdempotencyService } from './idempotency.service';
import {
  IDEMPOTENT_KEY,
  IDEMPOTENT_COMMAND_TYPE_KEY,
  IDEMPOTENT_REPLAY_SAFE_KEY,
} from './idempotency.decorator';
import { MetricsService } from '../../modules/metrics/metrics.service';

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly idempotencyService: IdempotencyService,
    private readonly metricsService: MetricsService
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const isIdempotent = this.reflector.get<boolean>(IDEMPOTENT_KEY, context.getHandler());
    if (!isIdempotent) return next.handle();

    const commandType = this.reflector.get<string>(
      IDEMPOTENT_COMMAND_TYPE_KEY,
      context.getHandler()
    );
    const request = context.switchToHttp().getRequest();
    const idempotencyKey = request.headers['idempotency-key'];
    if (!idempotencyKey) {
      throw new BadRequestException('Idempotency-Key header is required for this operation');
    }

    const tenantId = request.tenantId;
    const requestHash = this.idempotencyService.hashRequestBody(request.body);

    return from(
      this.idempotencyService.checkAndReserve(tenantId, idempotencyKey, commandType, requestHash, {
        replaySafe: this.reflector.get<boolean>(IDEMPOTENT_REPLAY_SAFE_KEY, context.getHandler()),
      })
    ).pipe(
      switchMap((result) => {
        if (result.cached) {
          // Client retried a request with the same Idempotency-Key —
          // operationally useful signal (retry storms, flaky clients,
          // double-click UI bugs).
          this.metricsService.recordIdempotencyReplay(commandType);
          return of(result.cached.body);
        }
        return next.handle().pipe(
          // A failed handler leaves no response to replay: free the reservation, or every retry would
          // be told "in progress" until the stale timeout.
          catchError((error) =>
            from(
              this.idempotencyService
                .release(tenantId, idempotencyKey, result.reservedAt as Date)
                .catch(() => undefined)
            ).pipe(switchMap(() => throwError(() => error)))
          ),
          // Must await the DB write before letting the response go out — a
          // fire-and-forget write here leaves a window where a fast
          // duplicate request (the exact double-click scenario this
          // interceptor exists to prevent) can see responseStatus still
          // null and re-execute the handler instead of getting the cached
          // response.
          switchMap((responseBody) =>
            from(
              this.idempotencyService.storeResponse(
                tenantId,
                idempotencyKey,
                this.resolveStatus(context),
                responseBody
              )
            ).pipe(switchMap(() => of(responseBody)))
          )
        );
      })
    );
  }

  /**
   * The status a replay should report. Hardcoding 200 here persisted the
   * wrong status for every 201-returning POST.
   *
   * NestJS only calls `res.status(...)` when it actually writes the
   * response — i.e. after this interceptor has run — so `res.statusCode` is
   * still the express default at this point unless the handler set it
   * itself. The authoritative source is therefore the same metadata Nest
   * uses: `@HttpCode(...)` when present, otherwise Nest's own default of
   * 201 for POST and 200 for every other verb.
   */
  private resolveStatus(context: ExecutionContext): number {
    const httpCode = this.reflector.get<number>(HTTP_CODE_METADATA, context.getHandler());
    if (typeof httpCode === 'number') return httpCode;

    const http = context.switchToHttp();
    const statusCode = http.getResponse()?.statusCode;
    // Only trust an explicitly-set status (handler used @Res()/res.status()).
    if (typeof statusCode === 'number' && statusCode !== 200) return statusCode;

    return http.getRequest()?.method === 'POST' ? 201 : 200;
  }
}
