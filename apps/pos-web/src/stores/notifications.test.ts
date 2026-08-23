import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useNotificationStore } from './notifications';

function resetStore() {
  useNotificationStore.setState({ toasts: [] });
}

describe('useNotificationStore', () => {
  beforeEach(() => {
    resetStore();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('addToast dodaje toast sa jedinstvenim id-jem', () => {
    useNotificationStore.getState().addToast('Sto 3 — porudžbina #12 spremna');
    const { toasts } = useNotificationStore.getState();
    expect(toasts).toHaveLength(1);
    expect(toasts[0].message).toBe('Sto 3 — porudžbina #12 spremna');
    expect(toasts[0].id).toBeTruthy();
  });

  it('removeToast uklanja tačno taj toast', () => {
    useNotificationStore.getState().addToast('Prvi');
    useNotificationStore.getState().addToast('Drugi');
    const [first, second] = useNotificationStore.getState().toasts;
    useNotificationStore.getState().removeToast(first.id);

    const { toasts } = useNotificationStore.getState();
    expect(toasts).toHaveLength(1);
    expect(toasts[0].id).toBe(second.id);
  });

  it('auto-dismiss uklanja toast posle isteka vremena', () => {
    useNotificationStore.getState().addToast('Nestaje');
    expect(useNotificationStore.getState().toasts).toHaveLength(1);

    vi.advanceTimersByTime(8000);

    expect(useNotificationStore.getState().toasts).toHaveLength(0);
  });
});
