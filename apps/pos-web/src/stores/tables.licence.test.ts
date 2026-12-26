import { beforeEach, describe, expect, it, vi } from 'vitest';

const getMock = vi.fn();
vi.mock('@/api/client', () => ({
  apiClient: { get: (...args: unknown[]) => getMock(...args) },
}));
vi.mock('@/utils/config', () => ({
  config: {
    tenant: { defaultTenantId: 'tenant-1' },
    api: { baseUrl: 'http://localhost', timeout: 1000 },
  },
}));

const { useTablesStore } = await import('./tables');

const area = {
  id: 'a1',
  locationId: 'loc-1',
  name: 'Bašta',
  code: 'B',
  displayOrder: 0,
  isActive: true,
};
const table = {
  id: 't1',
  areaId: 'a1',
  number: 1,
  name: null,
  capacity: 4,
  status: 'occupied',
  position: {},
  isActive: true,
};

const refused = (status: number, data: unknown) => ({
  isAxiosError: true,
  response: { status, data },
});

function serve(areas: unknown, tables: unknown) {
  getMock.mockImplementation(async (url: string) => {
    if (url === '/areas') return areas;
    return tables;
  });
}

beforeEach(() => {
  getMock.mockReset();
  window.localStorage.clear();
  useTablesStore.setState({
    areas: [],
    tables: [],
    isLoading: false,
    error: null,
    loaded: false,
    fromCache: false,
  });
});

describe('table screen under a locked licence', () => {
  it('shows the plan it last loaded when the cloud answers 402', async () => {
    serve([area], [table]);
    await useTablesStore.getState().fetchTables('loc-1');
    expect(useTablesStore.getState().tables).toHaveLength(1);

    // A fresh page: empty store, cloud locked.
    useTablesStore.setState({ areas: [], tables: [], loaded: false });
    getMock.mockRejectedValue(refused(402, { code: 'licence_blocked', reason: 'suspended' }));
    await useTablesStore.getState().fetchTables('loc-1');

    const state = useTablesStore.getState();
    expect(state.loaded).toBe(true);
    expect(state.error).toBeNull();
    expect(state.tables.map((t) => t.id)).toEqual(['t1']);
    expect(state.areas.map((a) => a.id)).toEqual(['a1']);
    expect(state.fromCache).toBe(true);

    // The cloud answers again: the live plan replaces it and is trusted.
    serve([area], [{ ...table, status: 'available' }]);
    await useTablesStore.getState().fetchTables('loc-1');
    expect(useTablesStore.getState().fromCache).toBe(false);
    expect(useTablesStore.getState().tables[0].status).toBe('available');
  });

  it("reports the lock in the cashier's words when there is no plan to fall back on", async () => {
    getMock.mockRejectedValue(refused(402, { code: 'no_entitlement' }));
    await useTablesStore.getState().fetchTables('loc-1');

    const state = useTablesStore.getState();
    expect(state.loaded).toBe(false);
    expect(state.error).toContain('nema aktivnu licencu');
  });

  it('serves only the plan of the location it was loaded for', async () => {
    serve([area], [table]);
    await useTablesStore.getState().fetchTables('loc-1');

    useTablesStore.setState({ areas: [], tables: [], loaded: false });
    getMock.mockRejectedValue(refused(402, { code: 'licence_blocked', reason: 'suspended' }));
    await useTablesStore.getState().fetchTables('loc-2');

    const state = useTablesStore.getState();
    expect(state.loaded).toBe(false);
    expect(state.tables).toEqual([]);
    expect(state.error).toContain('Licenca je blokirana');
  });

  it('does not hide an ordinary failure behind the cached plan', async () => {
    serve([area], [table]);
    await useTablesStore.getState().fetchTables('loc-1');

    useTablesStore.setState({ areas: [], tables: [], loaded: false });
    getMock.mockRejectedValue(refused(500, { message: 'Baza nije dostupna' }));
    await useTablesStore.getState().fetchTables('loc-1');

    const state = useTablesStore.getState();
    expect(state.loaded).toBe(false);
    expect(state.tables).toEqual([]);
    expect(state.error).toBe('Baza nije dostupna');
  });
});
