import { SetMetadata } from '@nestjs/common';

export const AUDIT_ACTION_KEY = 'audit:action';
export const AUDIT_SKIP_KEY = 'audit:skip';

/**
 * Keeps the global interceptor from writing a row for this handler. For routes whose response
 * carries a secret (it would be stored in audit_logs.after) or that are polled without a tenant;
 * the handler must audit itself when the action matters.
 */
export const SkipAudit = () => SetMetadata(AUDIT_SKIP_KEY, true);

export const AuditAction = (action: string, resourceType?: string) => {
  return (target: any, propertyKey: string, descriptor: PropertyDescriptor) => {
    SetMetadata(AUDIT_ACTION_KEY, action)(target, propertyKey, descriptor);
    if (resourceType) {
      SetMetadata('audit:resourceType', resourceType)(target, propertyKey, descriptor);
    }
    return descriptor;
  };
};
