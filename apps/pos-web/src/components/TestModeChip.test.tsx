import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { TestModeChip } from './TestModeChip';
import { useReceiptModeStore } from '@/stores/receiptMode';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  useReceiptModeStore.getState().reset();
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

describe('TestModeChip', () => {
  it('shows nothing while test mode is off', async () => {
    await act(async () => root.render(<TestModeChip />));
    expect(host.textContent).toBe('');
  });

  it('shows TEST REŽIM while it is on, and follows the store', async () => {
    await act(async () => root.render(<TestModeChip />));
    await act(async () => useReceiptModeStore.setState({ trainingMode: true }));
    expect(host.textContent).toBe('TEST REŽIM');
    await act(async () =>
      useReceiptModeStore
        .getState()
        .apply({ trainingMode: false, canChooseNonFiscal: false, trainingSuspended: false })
    );
    expect(host.textContent).toBe('');
  });

  it('an unreadable state (null) changes nothing', async () => {
    useReceiptModeStore.setState({ trainingMode: true });
    await act(async () => root.render(<TestModeChip />));
    await act(async () => useReceiptModeStore.getState().apply(null));
    expect(host.textContent).toBe('TEST REŽIM');
  });
});
