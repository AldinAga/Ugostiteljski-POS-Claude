import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import StockCountScreen from '../StockCountScreen';
import { apiClient } from '@/api/client';
import type { StockCount } from '@/types';

vi.mock('@/api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

const patch = apiClient.patch as ReturnType<typeof vi.fn>;
const get = apiClient.get as ReturnType<typeof vi.fn>;

function setup(status: StockCount['status'] = 'draft', lines: unknown[] = []) {
  get.mockImplementation(async (url: string) =>
    url.startsWith('/inventory/stock-counts/')
      ? { id: 'c1', status, lines }
      : [
          { inventoryProductId: 'p1', name: 'Kafa', onHand: '5.000000' },
          { inventoryProductId: 'p2', name: 'Čaj', onHand: '2.000000' },
        ]
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <StockCountScreen
        tenantId="t1"
        count={{ id: 'c1', warehouseId: 'w1', status } as StockCount}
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
  it('starts a draft count before the first line, never sends systemQuantity, shows in_progress', async () => {
    patch
      .mockResolvedValueOnce({ status: 'in_progress' })
      .mockResolvedValueOnce({ systemQuantity: '5.000000' });
    setup();
    const input = await screen.findByLabelText('Izbrojano: Kafa');
    fireEvent.change(input, { target: { value: '3,5' } });
    expect(await screen.findByText('-1,5')).toBeTruthy();
    fireEvent.blur(input);

    await screen.findByText(/Status: U toku/);
    expect(patch.mock.calls[0][0]).toBe('/inventory/stock-counts/c1/start?tenantId=t1');
    expect(patch.mock.calls[1]).toEqual([
      '/inventory/stock-counts/c1/set-line?tenantId=t1',
      { inventoryProductId: 'p1', countedQuantity: 3.5 },
    ]);
  });

  it('does not call start again when the count is already in progress', async () => {
    patch.mockResolvedValueOnce({ systemQuantity: '5.000000' });
    setup('in_progress');
    const input = await screen.findByLabelText('Izbrojano: Kafa');
    fireEvent.change(input, { target: { value: '4' } });
    fireEvent.blur(input);
    await vi.waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0][0]).toContain('/set-line');
  });

  it('loads counted lines from GET and marks the rest as not counted', async () => {
    setup('in_progress', [
      {
        id: 'l1',
        inventoryProductId: 'p1',
        systemQuantity: '5.000000',
        countedQuantity: '4.000000',
      },
    ]);
    expect(((await screen.findByLabelText('Izbrojano: Kafa')) as HTMLInputElement).value).toBe('4');
    expect(await screen.findByText('-1')).toBeTruthy();
    expect(screen.getAllByText('neprebrojano')).toHaveLength(1);
  });

  it('maps a 409 from the server to Serbian copy', async () => {
    patch.mockRejectedValueOnce(Object.assign(new Error('Conflict'), { status: 409 }));
    setup('in_progress');
    const input = await screen.findByLabelText('Izbrojano: Kafa');
    fireEvent.change(input, { target: { value: '4' } });
    fireEvent.blur(input);
    expect((await screen.findByRole('alert')).textContent).toMatch(/Osvežite/);
  });

  it('blocks posting when the server system quantity differs from on-hand', async () => {
    patch
      .mockResolvedValueOnce({ systemQuantity: '0' })
      .mockResolvedValueOnce({ status: 'completed' });
    setup('in_progress');
    const input = await screen.findByLabelText('Izbrojano: Kafa');
    fireEvent.change(input, { target: { value: '3,5' } });
    fireEvent.blur(input);
    expect(await screen.findByRole('alert')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Završi popis' }));
    const post = await screen.findByRole('button', { name: 'Proknjiži razliku' });
    expect((post as HTMLButtonElement).disabled).toBe(true);
  });
});
