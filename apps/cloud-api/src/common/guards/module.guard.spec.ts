import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ModuleGuard } from './module.guard';
import { MODULE_KEY } from './module.decorator';
import { SKIP_AUTH_KEY } from './jwt-auth.decorator';
import * as schema from '../../database/schema';

function makeContext(
  request: any,
  metadata: Record<string, unknown>
): { context: ExecutionContext; reflector: Reflector } {
  const reflector = new Reflector();
  // Reflector.getAllAndOverride declares its key as `unknown`; under
  // strictFunctionTypes a `(key: string) => ...` mock is not assignable to it
  // (contravariance), so match the real signature and narrow at the lookup.
  jest
    .spyOn(reflector, 'getAllAndOverride')
    .mockImplementation((key: unknown) => metadata[key as string]);

  const context = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  } as unknown as ExecutionContext;

  return { context, reflector };
}

/**
 * Minimal fake Drizzle query builder: `.select().from(table).where(cond)`
 * resolves to whichever fixed row array was registered for that table via
 * `db.__rows`. Good enough for ModuleGuard, which only ever does a single
 * flat `select().from(...).where(...)` per table.
 */
function makeDb(rowsByTable: { tenantModuleSettings?: any[]; locationModuleSettings?: any[] }) {
  return {
    select: () => ({
      from: (table: any) => ({
        where: async () => {
          if (table === schema.tenantModuleSettings) {
            return rowsByTable.tenantModuleSettings ?? [];
          }
          if (table === schema.locationModuleSettings) {
            return rowsByTable.locationModuleSettings ?? [];
          }
          return [];
        },
      }),
    }),
  };
}

const NO_OP_DB = makeDb({});

describe('ModuleGuard', () => {
  it('allows through when no @RequireModule() metadata is present (no-op)', async () => {
    const { context, reflector } = makeContext({}, { [MODULE_KEY]: undefined });
    const guard = new ModuleGuard(reflector, NO_OP_DB);
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });

  it('allows through when @SkipAuth() is set, even without a snapshot', async () => {
    const { context, reflector } = makeContext(
      {},
      { [MODULE_KEY]: 'catalog', [SKIP_AUTH_KEY]: true }
    );
    const guard = new ModuleGuard(reflector, NO_OP_DB);
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });

  it('fails closed with 403 when there is no entitlement snapshot on the request', async () => {
    const { context, reflector } = makeContext({}, { [MODULE_KEY]: 'catalog' });
    const guard = new ModuleGuard(reflector, NO_OP_DB);
    await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
  });

  it('allows through when the module and its full dependency chain are entitled', async () => {
    // orders depends on catalog, identity (which depends on tenancy)
    const request = {
      entitlementSnapshot: {
        payload: {
          module_entitlements: [
            { moduleId: 'orders', entitled: true },
            { moduleId: 'catalog', entitled: true },
            { moduleId: 'identity', entitled: true },
            { moduleId: 'tenancy', entitled: true },
          ],
          features: [],
        },
      },
    };
    const { context, reflector } = makeContext(request, { [MODULE_KEY]: 'orders' });
    const guard = new ModuleGuard(reflector, NO_OP_DB);
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });

  it('denies naming the target module when it itself is not entitled', async () => {
    const request = {
      entitlementSnapshot: {
        payload: { module_entitlements: [{ moduleId: 'catalog', entitled: false }], features: [] },
      },
    };
    const { context, reflector } = makeContext(request, { [MODULE_KEY]: 'catalog' });
    const guard = new ModuleGuard(reflector, NO_OP_DB);
    await expect(guard.canActivate(context)).rejects.toThrow(/'catalog' is not entitled/);
  });

  it('denies naming the missing dependency when the target module is entitled but a dependency is not', async () => {
    // orders depends on catalog + identity; catalog is missing here
    const request = {
      entitlementSnapshot: {
        payload: {
          module_entitlements: [
            { moduleId: 'orders', entitled: true },
            { moduleId: 'identity', entitled: true },
            { moduleId: 'tenancy', entitled: true },
          ],
          features: [],
        },
      },
    };
    const { context, reflector } = makeContext(request, { [MODULE_KEY]: 'orders' });
    const guard = new ModuleGuard(reflector, NO_OP_DB);
    await expect(guard.canActivate(context)).rejects.toThrow(/dependency 'catalog'/);
  });

  it('falls back to the features[] array when no detailed module_entitlements entry exists', async () => {
    // 'tenancy' has no dependencies, so this exercises the features[] fallback in isolation.
    const request = {
      entitlementSnapshot: {
        payload: { module_entitlements: [], features: ['tenancy'] },
      },
    };
    const { context, reflector } = makeContext(request, { [MODULE_KEY]: 'tenancy' });
    const guard = new ModuleGuard(reflector, NO_OP_DB);
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });

  describe('precedence chain: central-tenant-override / local-tenant-disable / location-disable', () => {
    // 'tenancy' has no dependencies, so these exercise each tier in isolation.
    const entitledTenancyRequest = (extra: Record<string, unknown> = {}) => ({
      tenantId: 'tenant-1',
      entitlementSnapshot: {
        payload: { module_entitlements: [{ moduleId: 'tenancy', entitled: true }], features: [] },
      },
      headers: {},
      ...extra,
    });

    it('blocks a plan-entitled module that a central admin has forced off (central-tenant-override)', async () => {
      const db = makeDb({
        tenantModuleSettings: [
          { moduleKey: 'tenancy', setByActorType: 'central_admin', enabled: false },
        ],
      });
      const { context, reflector } = makeContext(entitledTenancyRequest(), {
        [MODULE_KEY]: 'tenancy',
      });
      const guard = new ModuleGuard(reflector, db);
      await expect(guard.canActivate(context)).rejects.toThrow(
        /disabled for this tenant by central override/
      );
    });

    it('blocks a plan-entitled module the tenant admin voluntarily disabled (local-tenant-disable)', async () => {
      const db = makeDb({
        tenantModuleSettings: [
          { moduleKey: 'tenancy', setByActorType: 'tenant_admin', enabled: false },
        ],
      });
      const { context, reflector } = makeContext(entitledTenancyRequest(), {
        [MODULE_KEY]: 'tenancy',
      });
      const guard = new ModuleGuard(reflector, db);
      await expect(guard.canActivate(context)).rejects.toThrow(/is disabled for this tenant/);
    });

    it('blocks at the location where it was location-disabled', async () => {
      // In production the DB's WHERE clause already scopes rows to the
      // requested locationId (see ModuleGuard.checkOverrides); this fake
      // simulates that pre-filtered result set for the blocked location.
      const db = makeDb({
        tenantModuleSettings: [],
        locationModuleSettings: [
          { moduleKey: 'tenancy', locationId: 'loc-no-kitchen', enabled: false },
        ],
      });

      const blockedRequest = entitledTenancyRequest({ locationId: 'loc-no-kitchen' });
      const { context: blockedCtx, reflector: blockedReflector } = makeContext(blockedRequest, {
        [MODULE_KEY]: 'tenancy',
      });
      const guardBlocked = new ModuleGuard(blockedReflector, db);
      await expect(guardBlocked.canActivate(blockedCtx)).rejects.toThrow(
        /disabled for this location/
      );
    });

    it('allows through at a different location than the one that was location-disabled', async () => {
      // A real query for 'loc-with-kitchen' would come back empty, since the
      // disable row only exists for 'loc-no-kitchen'.
      const db = makeDb({ tenantModuleSettings: [], locationModuleSettings: [] });

      const allowedRequest = entitledTenancyRequest({ locationId: 'loc-with-kitchen' });
      const { context: allowedCtx, reflector: allowedReflector } = makeContext(allowedRequest, {
        [MODULE_KEY]: 'tenancy',
      });
      const guardAllowed = new ModuleGuard(allowedReflector, db);
      await expect(guardAllowed.canActivate(allowedCtx)).resolves.toBe(true);
    });

    it('a central override forcing a module off beats a later tenant-admin attempt to re-enable it', async () => {
      const db = makeDb({
        tenantModuleSettings: [
          { moduleKey: 'tenancy', setByActorType: 'central_admin', enabled: false },
          { moduleKey: 'tenancy', setByActorType: 'tenant_admin', enabled: true },
        ],
      });
      const { context, reflector } = makeContext(entitledTenancyRequest(), {
        [MODULE_KEY]: 'tenancy',
      });
      const guard = new ModuleGuard(reflector, db);
      await expect(guard.canActivate(context)).rejects.toThrow(
        /disabled for this tenant by central override/
      );
    });

    it('allows through when no override/disable rows exist for the tenant', async () => {
      const db = makeDb({ tenantModuleSettings: [], locationModuleSettings: [] });
      const { context, reflector } = makeContext(entitledTenancyRequest(), {
        [MODULE_KEY]: 'tenancy',
      });
      const guard = new ModuleGuard(reflector, db);
      await expect(guard.canActivate(context)).resolves.toBe(true);
    });

    it('skips the override tiers entirely when request.tenantId is not resolvable (no DB call needed)', async () => {
      const request = {
        entitlementSnapshot: {
          payload: { module_entitlements: [{ moduleId: 'tenancy', entitled: true }], features: [] },
        },
      };
      const { context, reflector } = makeContext(request, { [MODULE_KEY]: 'tenancy' });
      const guard = new ModuleGuard(reflector, NO_OP_DB);
      await expect(guard.canActivate(context)).resolves.toBe(true);
    });
  });
});
