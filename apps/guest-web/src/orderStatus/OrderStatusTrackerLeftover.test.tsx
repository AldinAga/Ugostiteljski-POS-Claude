/** @author Ald1n <https://ald1n.com> */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('@/api/client', () => ({ apiClient: { get: vi.fn() } }));

import { apiClient } from '@/api/client';
import { OrderStatusTracker } from './OrderStatusTracker';
import { useOrderStatusStore } from './orderStatus';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const get = apiClient.get as unknown as ReturnType<typeof vi.fn>;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  get.mockReset();
  get.mockReturnValue(new Promise(() => {}));
  useOrderStatusStore.getState().reset();
  sessionStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const closed = { orderId: 'old', orderStatus: 'closed', itemCounts: { served: 2 } };

describe('leftover detection is bound to the order', () => {
  it('reports a leftover finished order once, for that order', async () => {
    get.mockResolvedValue(closed);
    const onLeftover = vi.fn();
    await act(async () =>
      root.render(<OrderStatusTracker orderId="old" onLeftover={onLeftover} />)
    );
    expect(onLeftover).toHaveBeenCalled();
    expect(useOrderStatusStore.getState().leftoverOrderId).toBe('old');
  });

  // scan a table with a closed order, then order: the new order must not be bounced to the menu
  // by what the old one left in the store (this fails when the mark is a bare flag).
  it('a mark left by an earlier order never fires for the next order', async () => {
    useOrderStatusStore.setState({ leftoverOrderId: 'old' });
    const onLeftover = vi.fn();
    await act(async () =>
      root.render(<OrderStatusTracker orderId="new" onLeftover={onLeftover} />)
    );
    expect(onLeftover).not.toHaveBeenCalled();
  });

  it('a mark for another order is ignored even if it appears while the new one is tracked', async () => {
    const onLeftover = vi.fn();
    await act(async () =>
      root.render(<OrderStatusTracker orderId="new" onLeftover={onLeftover} />)
    );
    await act(async () => useOrderStatusStore.setState({ leftoverOrderId: 'old' }));
    expect(onLeftover).not.toHaveBeenCalled();
  });
});
