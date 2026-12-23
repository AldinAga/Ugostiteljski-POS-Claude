import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { PfrOutageBanner, PFR_OUTAGE_POLL_MS } from './PfrOutageBanner';
import { useAuthStore } from '@/stores';
import { getFiscalQueueStatus, type FiscalQueueStatus } from '@/services/fiscal';

vi.mock('@/services/fiscal', () => ({ getFiscalQueueStatus: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const queue = vi.mocked(getFiscalQueueStatus);
let host: HTMLDivElement;
let root: Root;

const status = (over: Partial<FiscalQueueStatus> = {}): FiscalQueueStatus => ({
  waiting: 0,
  failedTerminal: 0,
  degraded: false,
  ...over,
});

async function render(path = '/tables') {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <PfrOutageBanner />
      </MemoryRouter>
    );
  });
}

describe('PfrOutageBanner', () => {
  beforeEach(() => {
    queue.mockReset();
    useAuthStore.setState({ isAuthenticated: true } as never);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it('says the fiscal processor is down and how many receipts wait', async () => {
    queue.mockResolvedValue(status({ degraded: true, waiting: 4, lastError: 'no_connection' }));
    await render();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      'Fiskalni procesor nedostupan, računi čekaju (4)'
    );
  });

  it('stays silent while a receipt is merely a few seconds late (not degraded)', async () => {
    queue.mockResolvedValue(status({ waiting: 1 }));
    await render();
    expect(host.textContent).toBe('');
  });

  it('points at the receipt list when a receipt gave up', async () => {
    queue.mockResolvedValue(status({ degraded: true, failedTerminal: 2 }));
    await render();
    expect(host.textContent).toContain('2 računa nije moglo da se fiskalizuje');
    expect(host.querySelector('a')?.getAttribute('href')).toBe('/fiscal');
    expect(host.textContent).not.toContain('čekaju');
  });

  it('shows nothing when the poll fails: an unreachable gateway is not an outage report', async () => {
    queue.mockRejectedValue(new Error('Network Error'));
    await render();
    expect(host.textContent).toBe('');
  });

  it('does not ask, and shows nothing, on the payment screen or when signed out', async () => {
    queue.mockResolvedValue(status({ degraded: true, waiting: 3 }));
    await render('/payment');
    expect(host.textContent).toBe('');
    expect(queue).not.toHaveBeenCalled();

    act(() => root.unmount());
    root = createRoot(host);
    useAuthStore.setState({ isAuthenticated: false } as never);
    await render('/tables');
    expect(host.textContent).toBe('');
    expect(queue).not.toHaveBeenCalled();
  });

  it('keeps asking, and clears the warning once the queue has drained', async () => {
    vi.useFakeTimers();
    queue.mockResolvedValueOnce(status({ degraded: true, waiting: 2 }));
    queue.mockResolvedValue(status());
    await render();
    expect(host.textContent).toContain('(2)');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PFR_OUTAGE_POLL_MS);
    });
    expect(queue).toHaveBeenCalledTimes(2);
    expect(host.textContent).toBe('');
  });
});
