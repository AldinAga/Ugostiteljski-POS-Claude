import { SetMetadata } from '@nestjs/common';

export const AUDIT_ACTION_KEY = 'audit:action';

export const AuditAction = (action: string, resourceType?: string) => {
  return (target: any, propertyKey: string, descriptor: PropertyDescriptor) => {
    SetMetadata(AUDIT_ACTION_KEY, action)(target, propertyKey, descriptor);
    if (resourceType) {
      SetMetadata('audit:resourceType', resourceType)(target, propertyKey, descriptor);
    }
    return descriptor;
  };
};
