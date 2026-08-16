import { describe, it, expect } from 'vitest';
import {
  ALL_MODULES,
  MODULE_KEYS,
  ModuleValidationError,
  assertNoCycles,
  getAllModules,
  getModule,
  getModuleDependencies,
  getModuleStatus,
  isModuleEnabled,
  validateModuleConfig,
} from './index';
import { ModuleEnablementContext, ModuleKey } from './index';

function ctx(
  tenant: ModuleEnablementContext['tenant'] = {},
  location: ModuleEnablementContext['location'] = {}
): ModuleEnablementContext {
  return { tenant, location };
}

describe('module registry catalogue', () => {
  it('registers all expected modules', () => {
    const expected = [
      'identity',
      'tenancy',
      'devices',
      'modules',
      'subscription',
      'catalog',
      'orders',
      'payments',
      'cash',
      'receipts',
      'production',
      'inventory',
      'procurement',
      'fiscalization',
      'analytics',
      'notifications',
      'audit',
    ];
    expect(MODULE_KEYS).toEqual(expected);
  });

  it('exports a fresh copy from getAllModules', () => {
    const copy = getAllModules();
    copy['audit'] = { ...copy['audit'], name: 'MUTATED' };
    expect(ALL_MODULES['audit'].name).not.toBe('MUTATED');
  });

  it('validates the full registry has no cycles', () => {
    expect(() => assertNoCycles()).not.toThrow();
  });

  it('returns known modules from getModule', () => {
    const inventory = getModule('inventory');
    expect(inventory?.name).toBe('Inventory');
    expect(inventory?.dependencies).toContain('catalog');
  });

  it('returns undefined for unknown keys', () => {
    expect(getModule('nope')).toBeUndefined();
    expect(getModuleDependencies('nope')).toEqual([]);
  });
});

describe('getModuleDependencies', () => {
  it('returns transitive-agnostic direct dependencies', () => {
    expect(getModuleDependencies('procurement')).toEqual([
      'inventory',
      'catalog',
    ]);
  });
});

describe('isModuleEnabled', () => {
  it('enables modules by default with no toggles', () => {
    expect(isModuleEnabled('catalog', ctx())).toBe(true);
  });

  it('enables a module only when its dependencies are enabled', () => {
    expect(isModuleEnabled('inventory', ctx({ disabled: new Set(['catalog']) }))).toBe(false);
  });

  it('honors tenant toggling when allowed', () => {
    expect(
      isModuleEnabled('catalog', ctx({ disabled: new Set(['catalog']) }))
    ).toBe(false);
  });

  it('ignores tenant toggling when disallowed', () => {
    // tenancy disallows tenant toggling.
    expect(isModuleEnabled('tenancy', ctx({ disabled: new Set(['tenancy']) }))).toBe(
      true
    );
  });

  it('honors location override only when allowed', () => {
    expect(
      isModuleEnabled('catalog', ctx({}, { disabled: new Set(['catalog']) }))
    ).toBe(false);
    // identity disallows location override.
    expect(
      isModuleEnabled('identity', ctx({}, { disabled: new Set(['identity']) }))
    ).toBe(true);
  });

  it('honors central blocking', () => {
    expect(
      isModuleEnabled('orders', ctx(undefined, undefined) as ModuleEnablementContext)
    ).toBe(true);
    const blocked = ctx({}, {});
    blocked.centrallyDisabled = new Set(['orders']);
    expect(isModuleEnabled('orders', blocked)).toBe(false);
  });
});

describe('getModuleStatus', () => {
  it('reports an unknown key as deprecated', () => {
    const status = getModuleStatus('nope' as ModuleKey, ctx());
    expect(status.enabled).toBe(false);
    expect(status.status).toBe('deprecated');
  });

  it('reports dependency failure reason', () => {
    const status = getModuleStatus(
      'orders',
      ctx({ disabled: new Set(['catalog']) })
    );
    expect(status.enabled).toBe(false);
    expect(status.reason).toContain('dependency');
  });
});

describe('validateModuleConfig', () => {
  it('accepts a valid config', () => {
    expect(() => validateModuleConfig({ key: 'inventory' })).not.toThrow();
  });

  it('rejects an unknown key', () => {
    expect(() =>
      validateModuleConfig({ key: 'nope' as ModuleKey })
    ).toThrow(ModuleValidationError);
  });

  it('rejects unknown dependencies and surfaces', () => {
    expect(() =>
      validateModuleConfig({
        key: 'inventory',
        dependencies: ['bogus' as ModuleKey],
      })
    ).toThrow(/unknown dependency/);

    expect(() =>
      validateModuleConfig({ key: 'inventory', surfaces: ['desktop' as never] })
    ).toThrow(/invalid surface/);
  });

  it('rejects a module depending on itself', () => {
    expect(() =>
      validateModuleConfig({ key: 'inventory', dependencies: ['inventory'] })
    ).toThrow(/depend on itself/);
  });
});
