import { Injectable, NestInterceptor, ExecutionContext, CallHandler } from '@nestjs/common';
import { Observable, tap } from 'rxjs';
import { Reflector } from '@nestjs/core';
import { AuditService } from './audit.service';
import { AUDIT_ACTION_KEY, AUDIT_SKIP_KEY } from './audit.decorator';

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(
    private readonly auditService: AuditService,
    private readonly reflector: Reflector
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const request = context.switchToHttp().getRequest();
    const method = request.method;
    const route = request.route?.path ?? request.url;

    // Only audit mutating operations
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      return next.handle();
    }

    const handler = context.getHandler();
    if (this.reflector.get<boolean>(AUDIT_SKIP_KEY, handler)) {
      return next.handle();
    }

    // Try to get explicit action from decorator
    const explicitAction = this.reflector.get<string>(AUDIT_ACTION_KEY, handler);
    const explicitResourceType = this.reflector.get<string>('audit:resourceType', handler);

    // Derive action from method + route if not explicit
    const action = explicitAction ?? this.deriveAction(method, route);
    const resourceType = explicitResourceType ?? this.deriveResourceType(route);

    // Get tenant/actor from request (set by middleware/guards)
    const tenantId = request.tenantId;
    const actorId = request.actorId ?? request.user?.id ?? request.employee?.id;
    const actorType =
      request.actorType ?? (request.employee ? 'employee' : request.user ? 'user' : 'system');
    const correlationId = request.correlationId;
    const requestId = request.requestId;
    const ipAddress = request.ip;
    const userAgent = request.headers['user-agent'];

    // Resource ID from params (e.g., /tenants/:id -> id)
    const resourceId = request.params?.id;

    return next.handle().pipe(
      tap({
        next: (result) => {
          // Log after successful mutation
          this.auditService.log({
            tenantId,
            actorType,
            actorId,
            action,
            resourceType,
            resourceId,
            locationId: request.locationId,
            correlationId,
            requestId,
            after: result,
            metadata: request.auditMetadata,
            ipAddress,
            userAgent,
          });
        },
        error: () => {
          // Could log failed attempts if needed
        },
      })
    );
  }

  private deriveAction(method: string, route: string): string {
    const resource = route.split('/').filter(Boolean).pop()?.split('?')[0] ?? 'unknown';
    const actions: Record<string, string> = {
      POST: 'create',
      PUT: 'update',
      PATCH: 'update',
      DELETE: 'delete',
    };
    return `${resource}.${actions[method] ?? 'mutate'}`;
  }

  private deriveResourceType(route: string): string {
    return route.split('/').filter(Boolean)[0] ?? 'unknown';
  }
}
