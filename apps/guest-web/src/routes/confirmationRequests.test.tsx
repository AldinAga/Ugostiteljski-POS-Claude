/** @author Ald1n <https://ald1n.com> */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

vi.mock('@/api/client', () => ({
  API_BASE: '/api/backend',
  apiClient: { get: vi.fn().mockResolvedValue([]), post: vi.fn() },
}));

import { apiClient } from '@/api/client';
import { ConfirmationPage } from '@/routes';
import { useSessionStore } from '@/stores/session';
import { useCartStore } from '@/stores/cart';
import { useGuestRequestStore } from '@/stores/guestRequests';
import { setLang } from '@/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const post = apiClient.post as unknown as ReturnType<typeof vi.fn>;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  useSessionStore.setState({
    session: {
      accessToken: 't',
      tenantId: 'ten',
      locationId: 'loc',
      currency: 'RSD',
      tableId: 'tab',
      tableLabel: 'Sto 1',
      employeeId: 'emp',
    },
  });
  useCartStore.setState({ lastOrderId: null });
  useGuestRequestStore.getState().reset();
  post.mockReset();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function mount() {
  await act(async () =>
    root.render(
      <MemoryRouter>
        <ConfirmationPage />
      </MemoryRouter>
    )
  );
}

// The menu redirects to /poslato as soon as an order exists, so this page is where a guest is
// when they want the bill: the request bar has to be here too.
describe('request bar on the confirmation page', () => {
  it.each([
    ['sr', 'Pozovi konobara', 'Zatraži račun'],
    ['en', 'Call waiter', 'Request bill'],
    ['de', 'Kellner rufen', 'Rechnung anfordern'],
  ] as const)('shows both buttons in %s', async (lang, call, bill) => {
    setLang(lang);
    await mount();
    const labels = [...host.querySelectorAll('.guest-request-bar button')].map((b) =>
      b.textContent?.trim()
    );
    expect(labels).toEqual([call, bill]);
  });

  it('asking for the bill sends a request_bill for this table session', async () => {
    setLang('sr');
    post.mockResolvedValue({
      id: 'r1',
      type: 'request_bill',
      status: 'open',
      createdAt: '2026-12-23T10:00:00Z',
      acknowledgedAt: null,
    });
    await mount();
    const bill = host.querySelectorAll<HTMLButtonElement>('.guest-request-bar button')[1];
    await act(async () => bill.click());
    expect(post).toHaveBeenCalledWith('/guest/requests', { type: 'request_bill' });
  });
});
