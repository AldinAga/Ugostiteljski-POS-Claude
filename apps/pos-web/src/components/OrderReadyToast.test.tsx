import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { OrderReadyToast } from './OrderReadyToast';
import { useNotificationStore } from '@/stores/notifications';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

describe('OrderReadyToast action', () => {
  beforeEach(() => {
    useNotificationStore.setState({ toasts: [] });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  async function tapAction(result: unknown) {
    useNotificationStore.getState().addToast('Sto 4 — traži račun', {
      persistent: true,
      action: { label: 'Preuzeto', run: async () => result },
    });
    act(() => root.render(<OrderReadyToast />));
    const button = host.querySelector<HTMLButtonElement>('.order-ready-toast-action')!;
    await act(async () => {
      button.click();
    });
  }

  it('shows an inline retry hint when the action reports failure', async () => {
    await tapAction('failed');
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      'Nije uspelo — pokušajte ponovo'
    );
    // The action did not dismiss the toast.
    expect(useNotificationStore.getState().toasts).toHaveLength(1);
  });

  it('shows no hint when the action succeeds', async () => {
    await tapAction('acknowledged');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
