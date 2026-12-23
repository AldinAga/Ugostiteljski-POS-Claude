/** @author Ald1n <https://ald1n.com> */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('@/api/client', () => ({ apiClient: { get: vi.fn() } }));

import { apiClient } from '@/api/client';
import { OrderStatusTracker } from './OrderStatusTracker';
import { STALE_AFTER_FAILED_POLLS, useOrderStatusStore } from './orderStatus';
import { setLang, translate } from '@/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const get = apiClient.get as unknown as ReturnType<typeof vi.fn>;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLang('sr');
  // The poll never answers, so only what the test puts in the store is on screen.
  get.mockReset();
  get.mockReturnValue(new Promise(() => {}));
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

// The real tracker, not just the view: the failed-poll count has to reach it.
describe('OrderStatusTracker staleness', () => {
  async function mount() {
    await act(async () => root.render(<OrderStatusTracker orderId="o1" />));
  }
  const note = () => translate('sr', 'orderStatus.stale');

  it('shows the out-of-date note once enough polls in a row failed', async () => {
    await mount();
    expect(host.textContent).not.toContain(note());
    await act(async () => {
      useOrderStatusStore.setState({ step: 'preparing', failedPolls: STALE_AFTER_FAILED_POLLS });
    });
    expect(host.textContent).toContain(note());
    expect(host.querySelector('[role="status"]')).not.toBeNull();
  });

  it('does not show it for fewer failures, and drops it after a good answer', async () => {
    await mount();
    await act(async () => {
      useOrderStatusStore.setState({
        step: 'preparing',
        failedPolls: STALE_AFTER_FAILED_POLLS - 1,
      });
    });
    expect(host.textContent).not.toContain(note());
    await act(async () => useOrderStatusStore.setState({ failedPolls: STALE_AFTER_FAILED_POLLS }));
    expect(host.textContent).toContain(note());
    await act(async () => useOrderStatusStore.setState({ failedPolls: 0 }));
    expect(host.textContent).not.toContain(note());
  });
});
