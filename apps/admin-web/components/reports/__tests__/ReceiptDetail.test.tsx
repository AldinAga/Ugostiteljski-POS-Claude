import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { apiClient } from '@/api/client';

vi.mock('@/api/client', () => ({ apiClient: { get: vi.fn() } }));
const flagMock = vi.hoisted(() => ({ ITEM_BALANCES_ENABLED: true }));
vi.mock('@/lib/itemBalancesFlag', () => flagMock);

const { useAuthStore } = await import('@/stores/auth-store');
const { ReceiptDetailSection } = await import('../ReceiptDetail');

const get = apiClient.get as ReturnType<typeof vi.fn>;
const ID = '123e4567-e89b-12d3-a456-426614174000';

function signIn(permissions: string[]) {
  useAuthStore.setState({
    user: { id: 'e', email: 'a@b.c', name: 'A', role: '', tenantId: 't1', permissions },
    isAuthenticated: true,
    permissionsLoaded: true,
    permissionsError: null,
  });
}
function renderSection() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <ReceiptDetailSection currency="RSD" />
    </QueryClientProvider>
  );
}
async function open() {
  fireEvent.change(screen.getByLabelText('ID računa'), { target: { value: ID } });
  fireEvent.click(screen.getByRole('button', { name: 'Prikaži detalj' }));
}
const order = {
  id: ID,
  items: [
    { id: 'a', productName: 'Pivo', variantName: '0,5 l', quantity: 2 },
    { id: 'b', productName: 'Kafa', quantity: 1 },
    { id: 'c', productName: 'Sok', quantity: 1 },
  ],
};
const balances = [
  { orderItemId: 'a', lineTotalMinor: 60000, allocatedMinor: 20000, remainingMinor: 40000 },
  { orderItemId: 'b', lineTotalMinor: 30000, allocatedMinor: 30000, remainingMinor: 0 },
];
const route = (o: unknown, b: unknown) =>
  get.mockImplementation((url: string) =>
    url.endsWith('/item-balances') ? (b as Promise<unknown>) : (o as Promise<unknown>)
  );

describe('ReceiptDetailSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    flagMock.ITEM_BALANCES_ENABLED = true;
    signIn(['orders.read']);
  });

  it('flag off: renders nothing and makes no request', () => {
    flagMock.ITEM_BALANCES_ENABLED = false;
    const { container } = renderSection();
    expect(container.innerHTML).toBe('');
    expect(get).not.toHaveBeenCalled();
  });

  it('without orders.read: renders nothing', () => {
    signIn(['analytics.reports.view']);
    const { container } = renderSection();
    expect(container.innerHTML).toBe('');
    expect(get).not.toHaveBeenCalled();
  });

  it('rejects a non-uuid id without a request', async () => {
    renderSection();
    fireEvent.change(screen.getByLabelText('ID računa'), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Prikaži detalj' }));
    expect(screen.getByRole('alert').textContent).toMatch(/ispravan ID/);
    expect(get).not.toHaveBeenCalled();
  });

  it('shows paid, remaining, "—" for a line with no balance, and Plaćeno only at remaining 0', async () => {
    route(Promise.resolve(order), Promise.resolve(balances));
    renderSection();
    await open();
    expect(screen.getByRole('status', { name: 'Učitavanje računa' })).toBeTruthy();
    await screen.findByText('Pivo (0,5 l)');
    expect(get).toHaveBeenCalledWith(`/orders/${ID}`);
    expect(get).toHaveBeenCalledWith(`/orders/${ID}/item-balances`);
    const items = screen.getAllByRole('listitem');
    expect(items[0].textContent).toContain('200,00 din.');
    expect(items[0].textContent).toContain('400,00 din.');
    expect(items[0].textContent).not.toContain('Plaćeno ✓');
    expect(items[0].querySelector('[data-testid="line-status"]')?.textContent).toBe('Delimično');
    expect(items[1].querySelector('[data-testid="line-status"]')?.textContent).toContain('Plaćeno');
    expect(items[2].textContent).toContain('—');
    expect(items[2].textContent).not.toContain('0,00');
    expect(items[2].querySelector('[data-testid="line-status"]')).toBeNull();
  });

  it('empty items: says so, no table', async () => {
    route(Promise.resolve({ id: ID, items: [] }), Promise.resolve([]));
    renderSection();
    await open();
    expect(await screen.findByText('Račun nema stavki.')).toBeTruthy();
  });

  it.each([
    [404, 'Račun nije pronađen.', false],
    [403, 'Nemate dozvolu za pregled računa.', false],
  ])('%i: alert, no retry, no lines', async (status, text, retry) => {
    route(Promise.reject(Object.assign(new Error('x'), { status })), Promise.resolve([]));
    renderSection();
    await open();
    expect((await screen.findByRole('alert')).textContent).toContain(text);
    expect(!!screen.queryByRole('button', { name: 'Pokušaj ponovo' })).toBe(retry);
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
  });

  it('network error: alert with retry that refetches and recovers', async () => {
    let fail = true;
    get.mockImplementation((url: string) => {
      if (fail) return Promise.reject(new TypeError('Failed to fetch'));
      return Promise.resolve(url.endsWith('/item-balances') ? balances : order);
    });
    renderSection();
    await open();
    expect((await screen.findByRole('alert')).textContent).toMatch(/Proverite vezu/);
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Pokušaj ponovo' }));
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(3));
  });
});
