import { collectDependencyChain, findLicenceBlock, findOverrideBlock } from './module-access';

describe('module-access', () => {
  it('chain includes the module and its transitive dependencies', () => {
    const chain = collectDependencyChain('payments');
    expect(chain).toEqual(
      expect.arrayContaining(['payments', 'orders', 'catalog', 'identity', 'tenancy'])
    );
  });

  it('licence block names the first module missing from the licence', () => {
    const chain = collectDependencyChain('orders');
    expect(findLicenceBlock(chain, new Set(chain))).toBeNull();
    const missing = new Set(chain.filter((k) => k !== 'catalog'));
    expect(findLicenceBlock(chain, missing)).toBe('catalog');
  });

  it('tenant disable wins over location row, only tenant_admin rows count, enabled:true is no block', () => {
    const chain = collectDependencyChain('orders');
    const tenant = [{ moduleKey: 'orders', setByActorType: 'tenant_admin', enabled: false }];
    expect(findOverrideBlock(chain, tenant, [{ moduleKey: 'orders', enabled: false }])).toEqual({
      tier: 'tenant',
      key: 'orders',
    });
    expect(
      findOverrideBlock(
        chain,
        [{ moduleKey: 'orders', setByActorType: 'operator', enabled: false }],
        []
      )
    ).toBeNull();
    expect(
      findOverrideBlock(
        chain,
        [{ moduleKey: 'orders', setByActorType: 'tenant_admin', enabled: true }],
        []
      )
    ).toBeNull();
    expect(findOverrideBlock(chain, [], [{ moduleKey: 'catalog', enabled: false }])).toEqual({
      tier: 'location',
      key: 'catalog',
    });
  });
});
