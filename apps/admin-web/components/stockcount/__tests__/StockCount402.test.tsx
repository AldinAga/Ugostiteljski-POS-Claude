import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { setLicenceLockLevel } from '@/lib/licenceLock';
import { isOff } from '@/lib/__tests__/licenceStates';
import { CASES_402, lockLike, serverError } from '@/lib/__tests__/licence402Cases';
import { apiClient } from '@/api/client';
import type { StockCount, Warehouse } from '@/types';
import StockCountScreen from '../StockCountScreen';
import StockCountsTab from '../StockCountsTab';

// The mock keeps the real pre-flight: a write under the lock is refused before any request.
vi.mock('@/api/client', async () => {
  const { assertWritable } = await import('@/lib/licenceLock');
  const write = vi.fn(async (url: string) => {
    assertWritable(url);
    return {};
  });
  return { apiClient: { get: vi.fn(), post: write, put: write, patch: write, delete: write } };
});

const get = apiClient.get as ReturnType<typeof vi.fn>;
const patch = apiClient.patch as ReturnType<typeof vi.fn>;
const post = apiClient.post as ReturnType<typeof vi.fn>;

const wrap = (ui: React.ReactElement) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {ui}
  </QueryClientProvider>
);
const screenEl = () =>
  wrap(
    <StockCountScreen
      tenantId="t1"
      count={{ id: 'c1', warehouseId: 'w1', status: 'in_progress' } as StockCount}
      warehouseName="Glavno"
      canEdit
      onBack={() => {}}
    />
  );
const tabEl = () =>
  wrap(
    <StockCountsTab
      tenantId="t1"
      warehouses={[{ id: 'w1', name: 'Glavno' } as Warehouse]}
      canEdit
    />
  );

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  setLicenceLockLevel('none');
});

describe.each(CASES_402)('stock count screen, $name', (c) => {
  it('read: detail and levels both refused, the text appears once', async () => {
    get.mockRejectedValue(serverError(c));
    render(screenEl());
    expect(await screen.findAllByText(c.text)).toHaveLength(1);
    expect(screen.queryByText(/Nije moguće učitati/)).toBeNull();
  });

  it('write, server 402: once, not the generic text', async () => {
    get.mockImplementation(async (url: string) =>
      url.startsWith('/inventory/stock-counts/')
        ? { id: 'c1', status: 'in_progress', lines: [] }
        : [{ inventoryProductId: 'p1', name: 'Kafa', onHand: '5.000000' }]
    );
    patch.mockRejectedValueOnce(serverError(c));
    render(screenEl());
    const input = await screen.findByLabelText('Izbrojano: Kafa');
    fireEvent.change(input, { target: { value: '4' } });
    fireEvent.blur(input);
    expect(await screen.findAllByText(c.text)).toHaveLength(1);
    expect(screen.queryByText(/Radnja nije uspela/)).toBeNull();
  });

  it('write, pre-flight under the lock: once', async () => {
    get.mockImplementation(async (url: string) =>
      url.startsWith('/inventory/stock-counts/')
        ? { id: 'c1', status: 'in_progress', lines: [] }
        : [{ inventoryProductId: 'p1', name: 'Kafa', onHand: '5.000000' }]
    );
    render(screenEl());
    const input = await screen.findByLabelText('Izbrojano: Kafa');
    // The lock lands while a count is being typed: the input switches off, and a save that
    // still gets through (value typed a moment before) is refused locally with the same text.
    fireEvent.change(input, { target: { value: '4' } });
    act(() => lockLike(c));
    expect(isOff(input)).toBe(true);
    fireEvent.blur(input);
    expect(await screen.findAllByText(c.text)).toHaveLength(1);
    expect(patch).toHaveBeenCalled();
  });
});

describe.each(CASES_402)('stock count list, $name', (c) => {
  it('read: once', async () => {
    get.mockRejectedValue(serverError(c));
    render(tabEl());
    expect(await screen.findAllByText(c.text)).toHaveLength(1);
  });

  it('refused start while the list read is refused too: once', async () => {
    get.mockRejectedValue(serverError(c));
    post.mockRejectedValueOnce(serverError(c));
    render(tabEl());
    await screen.findAllByText(c.text);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'w1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pokreni popis' }));
    await vi.waitFor(() => expect(post).toHaveBeenCalled());
    expect(await screen.findAllByText(c.text)).toHaveLength(1);
    expect(screen.queryByText(/Popis nije pokrenut/)).toBeNull();
  });

  it('start under the lock: the button is off, nothing is sent', async () => {
    get.mockResolvedValue([]);
    render(tabEl());
    await screen.findByText('Nema popisa zaliha.');
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'w1' } });
    expect(isOff(screen.getByRole('button', { name: 'Pokreni popis' }))).toBe(false);
    act(() => lockLike(c));
    expect(isOff(screen.getByRole('button', { name: 'Pokreni popis' }))).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Pokreni popis' }));
    expect(post).not.toHaveBeenCalled();
  });
});
