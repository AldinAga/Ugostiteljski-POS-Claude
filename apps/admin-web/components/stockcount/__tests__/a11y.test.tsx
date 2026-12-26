/** @author Ald1n <https://ald1n.com> */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import StockCountScreen from '../StockCountScreen';
import StockCountsTab from '../StockCountsTab';
import { apiClient } from '@/api/client';
import type { StockCount } from '@/types';

vi.mock('@/api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));
const get = apiClient.get as ReturnType<typeof vi.fn>;

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('Popisi: pristupačnost', () => {
  it('list: a failed load is an alert, not "Nema popisa zaliha."', async () => {
    get.mockRejectedValue(new Error('x'));
    wrap(<StockCountsTab tenantId="t1" warehouses={[]} canEdit={false} />);
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Nije moguće učitati popise zaliha.'
    );
    expect(screen.queryByText('Nema popisa zaliha.')).toBeNull();
  });

  it('list: the open button names its warehouse', async () => {
    get.mockResolvedValue([{ id: 'c1', warehouseId: 'w1', status: 'draft' }]);
    wrap(
      <StockCountsTab
        tenantId="t1"
        warehouses={[{ id: 'w1', name: 'Glavno' } as never]}
        canEdit={false}
      />
    );
    expect(await screen.findByRole('button', { name: 'Otvori popis: Glavno' })).toBeTruthy();
  });

  it('screen: a failed stock load is an alert, not "Nema artikala"', async () => {
    get.mockRejectedValue(new Error('x'));
    wrap(
      <StockCountScreen
        tenantId="t1"
        count={{ id: 'c1', warehouseId: 'w1', status: 'draft' } as StockCount}
        warehouseName="Glavno"
        canEdit
        onBack={() => {}}
      />
    );
    expect(await screen.findByText('Nije moguće učitati stanje zaliha.')).toBeTruthy();
    expect(screen.queryByText('Nema artikala za prikaz.')).toBeNull();
  });

  it('screen: the table scrolls inside its own wrapper at 375px', async () => {
    get.mockImplementation(async (url: string) =>
      url.startsWith('/inventory/stock-counts/')
        ? { id: 'c1', status: 'draft', lines: [] }
        : [{ inventoryProductId: 'p1', name: 'Kafa', onHand: '5' }]
    );
    wrap(
      <StockCountScreen
        tenantId="t1"
        count={{ id: 'c1', warehouseId: 'w1', status: 'draft' } as StockCount}
        warehouseName="Glavno"
        canEdit
        onBack={() => {}}
      />
    );
    const table = await screen.findByRole('table');
    expect(table.parentElement!.className).toContain('overflow-x-auto');
  });
});
