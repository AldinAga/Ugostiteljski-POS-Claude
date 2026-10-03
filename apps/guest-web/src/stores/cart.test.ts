import { beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.fn();
vi.mock('@/api/client', () => ({ apiClient: { post: (...a: unknown[]) => post(...a) } }));

const { useCartStore } = await import('./cart');
const { useSessionStore } = await import('./session');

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

  it('falls back to a generic Serbian message for an error without a server message', async () => {
    post.mockRejectedValueOnce(new Error('Network Error'));
    await useCartStore.getState().submitOrder();
    expect(useCartStore.getState().error).toBe('Slanje narudžbine nije uspelo.');
  });
});
