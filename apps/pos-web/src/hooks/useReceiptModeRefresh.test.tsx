import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const read = vi.hoisted(() => vi.fn());
vi.mock('@/services/fiscal', () => ({ readReceiptMode: read }));

import { useReceiptModeRefresh } from './useReceiptModeRefresh';
import { useAuthStore } from '@/stores';
import { useReceiptModeStore } from '@/stores/receiptMode';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mode = (trainingMode: boolean) => ({
  trainingMode,
  canChooseNonFiscal: false,
  trainingSuspended: false,
});

function Probe() {
  useReceiptModeRefresh();
  return null;
}

let host: HTMLDivElement;
let root: Root;

async function mount() {
  await act(async () => {
    root.render(<Probe />);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  read.mockReset();
  useReceiptModeStore.getState().reset();
  useAuthStore.setState({ isAuthenticated: true });
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  useAuthStore.setState({ isAuthenticated: false });
});

describe('useReceiptModeRefresh', () => {
  it('reads once after sign-in and puts the answer in the shared store', async () => {
    read.mockResolvedValue(mode(true));
    await mount();
    expect(read).toHaveBeenCalledTimes(1);
    expect(useReceiptModeStore.getState().trainingMode).toBe(true);
  });

  it('reads nothing while signed out, and clears the mark', async () => {
    useReceiptModeStore.setState({ trainingMode: true });
    useAuthStore.setState({ isAuthenticated: false });
    await mount();
    expect(read).not.toHaveBeenCalled();
    expect(useReceiptModeStore.getState().trainingMode).toBe(false);
  });

  it('re-reads on a slow timer, not on every render', async () => {
    read.mockResolvedValue(mode(false));
    await mount();
    await mount();
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValue(mode(true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(useReceiptModeStore.getState().trainingMode).toBe(true);
  });

  it('a failed read keeps the last known state', async () => {
    read.mockResolvedValueOnce(mode(true)).mockResolvedValue(null);
    await mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(useReceiptModeStore.getState().trainingMode).toBe(true);
  });
});
