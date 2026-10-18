import { beforeEach, describe, expect, it, vi } from 'vitest';

const getMock = vi.fn();
vi.mock('@/api/client', () => ({ apiClient: { get: (...args: unknown[]) => getMock(...args) } }));
vi.mock('@/utils/config', () => ({ config: { tenant: { defaultTenantId: '' } } }));

const { useCatalogStore } = await import('./catalog');
const { saveDeviceCredential } = await import('@/utils/deviceCredential');

describe('catalog store tenant', () => {
  beforeEach(() => {
    getMock.mockReset();
    localStorage.clear();
    useCatalogStore.setState({
      categories: [],
      products: [],
      isLoading: false,
      error: null,
      loaded: false,
    });
  });

  it('loads the catalog for a paired terminal even though the build has no tenant', async () => {
    saveDeviceCredential({ deviceId: 'd1', credential: 'c'.repeat(64), tenantId: 'tenant-real' });
    getMock.mockResolvedValueOnce([]).mockResolvedValueOnce({ data: [] });

    await useCatalogStore.getState().fetchCatalog();

    expect(getMock).toHaveBeenCalled();
    expect(useCatalogStore.getState().error).toBeNull();
  });

  it('refuses to load, in Serbian, for a terminal with neither a pairing nor a build tenant', async () => {
    await useCatalogStore.getState().fetchCatalog();
    expect(getMock).not.toHaveBeenCalled();
    expect(useCatalogStore.getState().error).toMatch(/Terminal nije povezan/);
  });
});
