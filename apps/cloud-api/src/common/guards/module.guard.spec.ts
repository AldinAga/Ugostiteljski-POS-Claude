import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ModuleGuard } from './module.guard';
import { MODULE_KEY } from './module.decorator';
import { SKIP_AUTH_KEY } from './jwt-auth.decorator';

function makeContext(request: any, metadata: Record<string, unknown>): { context: ExecutionContext; reflector: Reflector } {
  const reflector = new Reflector();
  jest.spyOn(reflector, 'getAllAndOverride').mockImplementation((key: string) => metadata[key]);

  const context = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  } as unknown as ExecutionContext;

  return { context, reflector };
}

describe('ModuleGuard', () => {
  it('allows through when no @RequireModule() metadata is present (no-op)', async () => {
    const { context, reflector } = makeContext({}, { [MODULE_KEY]: undefined });
    const guard = new ModuleGuard(reflector);
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });

  it('allows through when @SkipAuth() is set, even without a snapshot', async () => {
    const { context, reflector } = makeContext(
      {},
      { [MODULE_KEY]: 'catalog', [SKIP_AUTH_KEY]: true },
    );
    const guard = new ModuleGuard(reflector);
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });

  it('fails closed with 403 when there is no entitlement snapshot on the request', async () => {
    const { context, reflector } = makeContext({}, { [MODULE_KEY]: 'catalog' });
    const guard = new ModuleGuard(reflector);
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
    const guard = new ModuleGuard(reflector);
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });

  it('denies naming the target module when it itself is not entitled', async () => {
    const request = {
      entitlementSnapshot: {
        payload: { module_entitlements: [{ moduleId: 'catalog', entitled: false }], features: [] },
      },
    };
    const { context, reflector } = makeContext(request, { [MODULE_KEY]: 'catalog' });
    const guard = new ModuleGuard(reflector);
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
    const guard = new ModuleGuard(reflector);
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
    const guard = new ModuleGuard(reflector);
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });
});
