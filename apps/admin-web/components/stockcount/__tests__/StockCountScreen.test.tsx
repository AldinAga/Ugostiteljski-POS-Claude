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

function setup(
  status: StockCount['status'] = 'draft',
  lines: unknown[] = [],
  kafaOnHand = '5.000000',
  failing?: 'detail' | 'levels'
) {
  const serverError = () => Object.assign(new Error('Internal Server Error'), { status: 500 });
  get.mockImplementation(async (url: string) => {
    if (url.startsWith('/inventory/stock-counts/')) {
      if (failing === 'detail') throw serverError();
      return { id: 'c1', status, lines };
    }
    if (failing === 'levels') throw serverError();
    return [
      { inventoryProductId: 'p1', name: 'Kafa', onHand: kafaOnHand },
      { inventoryProductId: 'p2', name: 'Čaj', onHand: '2.000000' },
    ];
  });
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
    // The input renders before the counted lines arrive; wait for the value, not the field.
    const input = (await screen.findByLabelText('Izbrojano: Kafa')) as HTMLInputElement;
    await vi.waitFor(() => expect(input.value).toBe('4'));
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
  it('shows no system-quantity warning once the count is posted (posting moved on-hand)', async () => {
    setup(
      'posted',
      [
        {
          id: 'l1',
          inventoryProductId: 'p1',
          systemQuantity: '5.000000',
          countedQuantity: '4.000000',
        },
      ],
      '4.000000'
    );
    // Wait for the counted line (and so `saved`) to load; otherwise the query below passes vacuously.
    const input = (await screen.findByLabelText('Izbrojano: Kafa')) as HTMLInputElement;
    await vi.waitFor(() => expect(input.value).toBe('4'));
    expect(screen.getByText(/Status: Proknjižen/)).toBeTruthy();
    expect(screen.queryByText(/ne poklapa se/)).toBeNull();
  });

  it('a failed start leaves the count a draft and sends no set-line', async () => {
    patch.mockRejectedValueOnce(
      Object.assign(new Error('Stock count not found or cannot be started'), { status: 404 })
    );
    setup();
    const input = await screen.findByLabelText('Izbrojano: Kafa');
    fireEvent.change(input, { target: { value: '4' } });
    fireEvent.blur(input);
    expect((await screen.findByRole('alert')).textContent).toMatch(/više nije u stanju/);
    expect(screen.getByText(/Status: Nacrt/)).toBeTruthy();
    expect(patch).toHaveBeenCalledTimes(1);
    expect(patch.mock.calls[0][0]).toContain('/start');
  });

  it('a non-402 failure loading the counted lines warns that the entries may be incomplete', async () => {
    setup('in_progress', [], '5.000000', 'detail');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Nije moguće učitati već unete količine popisa/);
    // The stock list still loads, so counting is not blocked by the warning.
    expect(await screen.findByLabelText('Izbrojano: Kafa')).toBeTruthy();
  });

  it('a non-402 failure loading stock levels shows one error and no table', async () => {
    setup('in_progress', [], '5.000000', 'levels');
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.map((a) => a.textContent)).toEqual(['Nije moguće učitati stanje zaliha.']);
    expect(screen.queryByLabelText('Izbrojano: Kafa')).toBeNull();
    expect(screen.queryByText('Nema artikala za prikaz.')).toBeNull();
  });

  it('two quick blurs on a draft send one start and both lines', async () => {
    patch.mockImplementation(async (url: string, body: { inventoryProductId?: string }) =>
      url.includes('/start')
        ? { status: 'in_progress' }
        : { systemQuantity: body.inventoryProductId === 'p1' ? '5.000000' : '2.000000' }
    );
    setup();
    const a = await screen.findByLabelText('Izbrojano: Kafa');
    const b = await screen.findByLabelText('Izbrojano: Čaj');
    fireEvent.change(a, { target: { value: '4' } });
    fireEvent.change(b, { target: { value: '1' } });
    fireEvent.blur(a);
    fireEvent.blur(b);
    await vi.waitFor(() =>
      expect(patch.mock.calls.filter((c) => String(c[0]).includes('/set-line'))).toHaveLength(2)
    );
    expect(patch.mock.calls.filter((c) => String(c[0]).includes('/start'))).toHaveLength(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
