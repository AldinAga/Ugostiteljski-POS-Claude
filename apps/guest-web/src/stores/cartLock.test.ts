/** @author Ald1n <https://ald1n.com> */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError } from 'axios';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: api }));

import { useCartStore } from '@/stores/cart';
import { useSessionStore } from '@/stores/session';
import { setLang, translate } from '@/i18n';

const session = {
  accessToken: 't',
  tenantId: 'ten',
  locationId: 'loc',
  currency: 'RSD',
  tableId: 'tab',
  tableLabel: 'Sto 1',
  employeeId: 'emp',
};
const line = {
  id: 'i1',
  productId: 'p1',
  productName: 'Pizza',
  quantity: 1,
  unitPriceMinor: 1000,
  modifiers: [],
  note: '',
};

function refused() {
  return new AxiosError('x', 'ERR_BAD_REQUEST', undefined, undefined, {
    status: 402,
    data: { code: 'licence_blocked' },
  } as never);
}

async function getRefused() {
  api.post.mockRejectedValue(refused());
  useCartStore.setState({ items: [line] as never });
  await useCartStore.getState().submitOrder();
}

beforeEach(() => {
  api.post.mockReset();
  setLang('sr');
  useSessionStore.setState({ session });
  useCartStore.getState().reset();
});

describe('order refusal state', () => {
  it('keeps the refusal text under its key so it follows a language switch', async () => {
    await getRefused();
    const s = useCartStore.getState();
    expect(s.orderLocked).toBe(true);
    expect(s.errorKey).toBe('unavailable.order');
    setLang('en');
    expect(translate('en', s.errorKey!)).toBe(translate('en', 'unavailable.order'));
  });

  it('reset() unlocks ordering and clears the refusal', async () => {
    await getRefused();
    useCartStore.getState().reset();
    const s = useCartStore.getState();
    expect(s.orderLocked).toBe(false);
    expect(s.error).toBeNull();
    expect(s.errorKey).toBeNull();
  });

  it('a new session unlocks ordering without a reload', async () => {
    await getRefused();
    useSessionStore.setState({ session: { ...session, accessToken: 't2' } });
    const s = useCartStore.getState();
    expect(s.orderLocked).toBe(false);
    expect(s.error).toBeNull();
    expect(s.errorKey).toBeNull();
  });

  it('ending the session unlocks ordering too', async () => {
    await getRefused();
    useSessionStore.setState({ session: null });
    expect(useCartStore.getState().orderLocked).toBe(false);
  });
});
