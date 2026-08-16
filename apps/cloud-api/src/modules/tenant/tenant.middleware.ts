import { Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { AsyncLocalStorage } from 'node:async_hooks';

export interface TenantContext {
  tenantId?: string;
  resolved: boolean;
}

// AsyncLocalStorage for tenant-scoped context
export const tenantStorage = new AsyncLocalStorage<TenantContext>();

@Injectable()
export class TenantMiddleware implements NestMiddleware {
  private readonly TENANT_HEADER = 'x-tenant-id';

  use(req: Request, res: Response, next: NextFunction) {
    const tenantId = req.headers[this.TENANT_HEADER] as string | undefined;

    const context: TenantContext = {
      tenantId,
      resolved: !!tenantId,
    };

    // Skeleton: tenant resolution (DB lookup, cache) will be added in a later phase
    tenantStorage.run(context, () => {
      next();
    });
  }
}

// Helper to access current tenant context anywhere in the request lifecycle
export function getTenantContext(): TenantContext | undefined {
  return tenantStorage.getStore();
}
