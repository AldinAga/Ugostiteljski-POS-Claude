import { beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.fn();
vi.mock('@/api/client', () => ({ apiClient: { post: (...a: unknown[]) => post(...a) } }));

const { useCartStore } = await import('./cart');
const { useSessionStore } = await import('./session');
const { setLang } = await import('@/i18n');

const ADOPTED = 'Porudžbinu sada vodi konobar — pozovite konobara';

function conflict(message: string) {
  return Object.assign(new Error('Request failed with status code 409'), {
    isAxiosError: true,
    response: { status: 409, data: { statusCode: 409, message, error: 'Conflict' } },
  });
}

describe('guest cart submit', () => {
  beforeEach(() => {
    post.mockReset();
    setLang('sr');
    useCartStore.setState({ items: [], isSubmitting: false, error: null, lastOrderId: null });
    useSessionStore.setState({
      session: {
        accessToken: 't',
        tenantId: 'tenant-1',
        locationId: 'loc-1',
        tableId: 'table-1',
        employeeId: 'guest-emp',
      },
    } as never);
    useCartStore.getState().addProduct({
      id: 'prod-1',
      name: 'Pivo',
      basePriceMinor: 30000,
    } as never);
  });

  it("shows the server's message when a waiter has taken the table over, keeping the cart", async () => {
    post.mockRejectedValueOnce(conflict(ADOPTED));

    await useCartStore.getState().submitOrder();

    const state = useCartStore.getState();
    expect(state.error).toBe(ADOPTED);
    expect(state.items).toHaveLength(1);
    expect(state.isSubmitting).toBe(false);
  });

  it('sends chosen modifiers and the note with the item, and keeps different choices on separate lines', async () => {
    const oat = { modifierId: 'm1', groupId: 'g1', name: 'Ovseno', priceDeltaMinor: 5000 };
    const product = { id: 'prod-2', name: 'Kafa', basePriceMinor: 20000 } as never;
    useCartStore.setState({ items: [] });
    useCartStore.getState().addProduct(product, { modifiers: [oat], note: ' bez šećera ' });
    useCartStore.getState().addProduct(product);
    const items = useCartStore.getState().items;
    expect(items).toHaveLength(2);
    expect(items[0].unitPriceMinor).toBe(25000);

    post.mockResolvedValue({ id: 'order-1' });
    await useCartStore.getState().submitOrder();
    const itemCall = post.mock.calls.find((c) => String(c[0]).endsWith('/items'))!;
    expect(itemCall[1]).toMatchObject({
      modifiers: [{ modifierId: 'm1', groupId: 'g1', quantity: 1 }],
      note: 'bez šećera',
    });
  });

  it('adds items when crypto.randomUUID is missing (plain http)', () => {
    vi.stubGlobal('crypto', {});
    try {
      useCartStore.setState({ items: [] });
      useCartStore.getState().addProduct({ id: 'p', name: 'Kafa', basePriceMinor: 1 } as never);
      expect(useCartStore.getState().items[0].id).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('falls back to a generic Serbian message for an error without a server message', async () => {
    post.mockRejectedValueOnce(
      Object.assign(new Error('x'), { response: { status: 400, data: {} } })
    );
    await useCartStore.getState().submitOrder();
    expect(useCartStore.getState().error).toBe('Slanje narudžbine nije uspelo.');
  });
});
