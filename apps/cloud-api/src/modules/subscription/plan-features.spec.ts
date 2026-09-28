import { MODULE_KEYS } from '@pos/module-registry';
import { CORE_MODULE_KEYS, entitledModuleKeys, normalizePlanFeatures } from './plan-features';

describe('normalizePlanFeatures', () => {
  it('keeps registry keys from the canonical array shape, in given order, dropping unknowns and duplicates', () => {
    expect(normalizePlanFeatures(['orders', 'bogus', 'catalog', 'orders', 42])).toEqual([
      'orders',
      'catalog',
    ]);
  });

  it('does not mistake the legacy numeric `devices` limit for a module toggle', () => {
    expect(normalizePlanFeatures({ kds: true, fiscal: true, devices: 5 })).toContain('orders');
    expect(normalizePlanFeatures({ devices: true })).toEqual(['devices']);
  });

  it('includes object-map registry keys only when their value is exactly true', () => {
    expect(
      normalizePlanFeatures({ orders: true, catalog: false, payments: 'yes', inventory: 1 })
    ).toEqual(['orders']);
  });

  it('honours legacy flags mixed into a registry-keyed map', () => {
    expect(normalizePlanFeatures({ orders: true, kds: true, fiscal: false })).toEqual([
      'orders',
      'production',
    ]);
  });

  it('reads the real legacy seed map as every module minus the flags switched off', () => {
    const free = normalizePlanFeatures({ kds: false, fiscal: false, devices: 1, locations: 1 });
    expect(free).toContain('orders');
    expect(free).toContain('identity');
    expect(free).not.toContain('production');
    expect(free).not.toContain('fiscalization');
    expect(free).toHaveLength(MODULE_KEYS.length - 2);

    const pro = normalizePlanFeatures({ kds: true, fiscal: true, devices: 5, locations: 3 });
    expect(pro).toEqual([...MODULE_KEYS]);
  });

  it('treats non-true legacy values (numbers, strings) as switched off', () => {
    expect(normalizePlanFeatures({ kds: 1, fiscal: true })).not.toContain('production');
  });

  it.each([[{}], [null], [undefined], ['orders'], [7]])('reads %p as no plan modules', (v) => {
    expect(normalizePlanFeatures(v)).toEqual([]);
  });
});

describe('entitledModuleKeys', () => {
  it('always entitles the core modules, even for an empty plan', () => {
    expect(entitledModuleKeys({})).toEqual([...CORE_MODULE_KEYS]);
    expect(entitledModuleKeys([])).toContain('identity');
  });

  it('adds the plan modules to the core set without duplicates', () => {
    const keys = entitledModuleKeys(['identity', 'orders']);
    expect(keys.filter((k) => k === 'identity')).toHaveLength(1);
    expect(keys).toEqual(expect.arrayContaining(['identity', 'tenancy', 'orders']));
    expect(keys).not.toContain('payments');
  });
});
