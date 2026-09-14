import { describe, it, expect } from 'vitest';
import { DefaultModuleAccessResolver, createModuleAccessResolver } from './module-access-resolver';
import type { EntitlementSnapshot, ModuleAccessContext } from '../types/entitlement-snapshot';
import type { ModuleEntitlement } from '../types/entitlement-snapshot';

function makeSnapshot(overrides: Partial<EntitlementSnapshot> = {}): EntitlementSnapshot {
  return {
    tenant_id: 'tenant-1',
    subscription_id: 'sub-1',
    status: 'active',
    revision: 1,
    valid_from: new Date(Date.now() - 86_400_000).toISOString(),
    valid_until: new Date(Date.now() + 86_400_000).toISOString(),
    issued_at: new Date().toISOString(),
    features: ['pos'],
    locations_limit: null,
    users_limit: null,
    module_entitlements: [],
    nonce: 'nonce',
    key_id: 'key-1',
    ...overrides,
  };
}

function makeContext(overrides: Partial<ModuleAccessContext> = {}): ModuleAccessContext {
  return { tenant: 'tenant-1', module: 'pos', user: 'user-1', ...overrides };
}

describe('DefaultModuleAccessResolver', () => {
  const resolver = new DefaultModuleAccessResolver();

  it('denies access on a tenant mismatch, regardless of feature entitlement', async () => {
    const result = await resolver.resolve(
      makeSnapshot({ tenant_id: 'tenant-1' }),
      makeContext({ tenant: 'tenant-2' })
    );
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('Tenant mismatch');
  });

  it('denies access when the module is not in the entitled features list', async () => {
    const result = await resolver.resolve(
      makeSnapshot({ features: ['kds'] }),
      makeContext({ module: 'inventory' })
    );
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('not entitled');
    expect(result.details).toMatchObject({ requestedModule: 'inventory' });
  });

  it('grants basic access when the module is entitled but has no detailed entitlement record', async () => {
    const result = await resolver.resolve(
      makeSnapshot({ features: ['pos'], module_entitlements: [] }),
      makeContext({ module: 'pos' })
    );
    expect(result.allowed).toBe(true);
    expect(result.details).toEqual({ accessLevel: 'basic' });
  });

  it('denies access when the detailed module entitlement is explicitly disabled', async () => {
    const moduleEntitlements: ModuleEntitlement[] = [{ moduleId: 'pos', entitled: false }];
    const result = await resolver.resolve(
      makeSnapshot({ features: ['pos'], module_entitlements: moduleEntitlements }),
      makeContext({ module: 'pos' })
    );
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('disabled');
  });

  it('grants full access with features/limits when the detailed entitlement allows it', async () => {
    const moduleEntitlements: ModuleEntitlement[] = [
      { moduleId: 'pos', entitled: true, features: { offline: true }, limits: { devices: 3 } },
    ];
    const result = await resolver.resolve(
      makeSnapshot({ features: ['pos'], module_entitlements: moduleEntitlements }),
      makeContext({ module: 'pos' })
    );
    expect(result.allowed).toBe(true);
    expect(result.features).toEqual({ offline: true });
    expect(result.limits).toEqual({ devices: 3 });
    expect(result.details).toEqual({ accessLevel: 'full' });
  });
});

describe('createModuleAccessResolver', () => {
  it('wraps a custom resolution function as a ModuleAccessResolver', async () => {
    const resolver = createModuleAccessResolver(async (_entitlement, context) => ({
      allowed: context.module === 'pos',
      reason: context.module === 'pos' ? undefined : 'custom denial',
    }));

    const allowedResult = await resolver.resolve(makeSnapshot(), makeContext({ module: 'pos' }));
    expect(allowedResult.allowed).toBe(true);

    const deniedResult = await resolver.resolve(
      makeSnapshot(),
      makeContext({ module: 'inventory' })
    );
    expect(deniedResult.allowed).toBe(false);
    expect(deniedResult.reason).toBe('custom denial');
  });
});
