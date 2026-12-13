import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import StockCountScreen from '../StockCountScreen';
import { apiClient } from '@/api/client';
import type { StockCount } from '@/types';

vi.mock('@/api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

const count = { id: 'c1', warehouseId: 'w1', status: 'draft' } as StockCount;

function setup() {
  (apiClient.get as ReturnType<typeof vi.fn>).mockResolvedValue([
    { inventoryProductId: 'p1', name: 'Kafa', onHand: '5.000000' },
  ]);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <StockCountScreen
        tenantId="t1"
        count={count}
        warehouseName="Glavno"
        canEdit
        onBack={() => {}}
      />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('StockCountScreen', () => {
  it('shows live variance and blocks posting when server system quantity is wrong', async () => {
    (apiClient.patch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ systemQuantity: '0' })
      .mockResolvedValueOnce({ status: 'completed' });
    setup();
    const input = await screen.findByLabelText('Izbrojano: Kafa');
    fireEvent.change(input, { target: { value: '3,5' } });
    expect(await screen.findByText('-1,5')).toBeTruthy();

    fireEvent.blur(input);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(apiClient.patch).toHaveBeenCalledWith(
      '/inventory/stock-counts/c1/set-line?tenantId=t1',
      { inventoryProductId: 'p1', countedQuantity: 3.5 }
    );

    fireEvent.click(screen.getByRole('button', { name: 'Završi popis' }));
    const post = await screen.findByRole('button', { name: 'Proknjiži razliku' });
    expect((post as HTMLButtonElement).disabled).toBe(true);
  });
});
