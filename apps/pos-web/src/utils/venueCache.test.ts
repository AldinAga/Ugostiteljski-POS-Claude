import { beforeEach, describe, expect, it, vi } from 'vitest';

let tenantId = 'tenant-a';
vi.mock('@/utils/tenant', () => ({ getActiveTenantId: () => tenantId }));

const { cacheFloorPlan, cachedFloorPlan, cacheLocationId, cachedLocationId } =
  await import('./venueCache');

beforeEach(() => {
  window.localStorage.clear();
  tenantId = 'tenant-a';
});

describe('venueCache', () => {
  it("never serves one restaurant's plan or location to another", () => {
    cacheLocationId('loc-a');
    cacheFloorPlan('loc-a', [{ id: 'area-a' }], [{ id: 'table-a' }]);

    tenantId = 'tenant-b';
    expect(cachedLocationId()).toBeNull();
    expect(cachedFloorPlan('loc-a')).toBeNull();

    // And the other way round: B's own cache does not overwrite or leak into A's.
    cacheLocationId('loc-b');
    cacheFloorPlan('loc-b', [{ id: 'area-b' }], [{ id: 'table-b' }]);
    tenantId = 'tenant-a';
    expect(cachedLocationId()).toBe('loc-a');
    expect(cachedFloorPlan<{ id: string }, { id: string }>('loc-a')?.tables).toEqual([
      { id: 'table-a' },
    ]);
    expect(cachedFloorPlan('loc-b')).toBeNull();
  });

  it('keeps each location of one restaurant apart', () => {
    cacheFloorPlan('loc-1', [], [{ id: 'one' }]);
    cacheFloorPlan('loc-2', [], [{ id: 'two' }]);

    expect(cachedFloorPlan<unknown, { id: string }>('loc-1')?.tables).toEqual([{ id: 'one' }]);
    expect(cachedFloorPlan<unknown, { id: string }>('loc-2')?.tables).toEqual([{ id: 'two' }]);
  });

  it('caches nothing without a tenant', () => {
    tenantId = '';
    cacheLocationId('loc-x');
    cacheFloorPlan('loc-x', [], []);

    expect(window.localStorage.length).toBe(0);
    expect(cachedLocationId()).toBeNull();
  });
});
