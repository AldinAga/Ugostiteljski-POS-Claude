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

  it('hides only suppressed-prefix toasts while suppressed, and shows them again after', () => {
    useNotificationStore.setState({ toasts: [], suppressedPrefixes: [] });
    const store = useNotificationStore.getState();
    store.addToast('Sto 4 — poziva konobara', { key: 'guest-request:a', persistent: true });
    store.addToast('Porudžbina spremna', { persistent: true });
    act(() => root.render(<OrderReadyToast />));
    let undo!: () => void;
    act(() => {
      undo = useNotificationStore.getState().suppressKeyPrefix('guest-request:');
    });
    expect(host.textContent).not.toContain('poziva konobara');
    expect(host.textContent).toContain('Porudžbina spremna');
    act(() => undo());
    expect(host.textContent).toContain('poziva konobara');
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

describe('OrderReadyToast placement', () => {
  const headers: HTMLElement[] = [];

  function mountHeader(bottom: number): HTMLElement {
    const header = document.createElement('header');
    header.className = 'pos-header';
    header.getBoundingClientRect = () => ({ bottom }) as DOMRect;
    document.body.appendChild(header);
    headers.push(header);
    return header;
  }

  beforeEach(() => {
    useNotificationStore.setState({ toasts: [], suppressedPrefixes: [] });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    headers.splice(0).forEach((h) => h.remove());
  });

  const stackTop = () => host.querySelector<HTMLElement>('.order-ready-toasts')!.style.top;

  it('sits below the page header', () => {
    mountHeader(64);
    useNotificationStore.getState().addToast('Sto 1 — traži račun', { persistent: true });
    act(() => root.render(<OrderReadyToast />));
    expect(stackTop()).toBe('calc(64px + var(--spacing-sm))');
  });

  it('follows the new page header when a toast outlives a navigation (order screen → Naplata)', async () => {
    // The toast appears on the order screen; the cashier then opens Naplata,
    // whose header replaces the old one. Measuring the detached header left the
    // stack at the top of the viewport, over the payment screen's „Nazad“.
    const orderHeader = mountHeader(64);
    useNotificationStore.getState().addToast('Šank — sto 1 — traži račun', { persistent: true });
    act(() => root.render(<OrderReadyToast />));

    await act(async () => {
      orderHeader.remove();
      mountHeader(132);
      // MutationObserver callbacks run as microtasks.
      await Promise.resolve();
    });

    expect(stackTop()).toBe('calc(132px + var(--spacing-sm))');
  });

  it('renders in the flow of a page that provides a toast lane (Naplata), so it covers no control', async () => {
    mountHeader(64);
    useNotificationStore.getState().addToast('Šank — sto 1 — traži račun', { persistent: true });
    act(() => root.render(<OrderReadyToast />));
    expect(host.querySelector('.order-ready-toasts')).not.toBeNull();

    // The payment screen mounts after the toast is already up.
    const lane = document.createElement('div');
    lane.className = 'toast-lane';
    document.body.appendChild(lane);
    headers.push(lane);
    await act(async () => {
      await Promise.resolve();
    });

    const stack = lane.querySelector<HTMLElement>('.order-ready-toasts');
    expect(stack).not.toBeNull();
    expect(stack!.classList.contains('order-ready-toasts--inline')).toBe(true);
    expect(stack!.style.top).toBe('');
    expect(stack!.textContent).toContain('traži račun');
    // Exactly one stack: the fixed overlay is gone, not duplicated.
    expect(document.querySelectorAll('.order-ready-toasts')).toHaveLength(1);
  });
});
