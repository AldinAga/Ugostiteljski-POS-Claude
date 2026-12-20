/** @author Ald1n <https://ald1n.com> */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('@/api/client', () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));

import { apiClient } from '@/api/client';
import { setLang } from '@/i18n';
import { useGuestRequestStore } from '@/stores/guestRequests';
import { GuestRequestBar } from './GuestRequestBar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const get = apiClient.get as unknown as ReturnType<typeof vi.fn>;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  setLang('sr');
  get.mockReset().mockResolvedValue([]);
  useGuestRequestStore.getState().reset();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const callButton = () => host.querySelectorAll('button')[0] as HTMLButtonElement;

describe('GuestRequestBar cooldown', () => {
  it('shows the countdown from retryAfterSeconds, ticks down and re-enables the button', async () => {
    await act(async () => root.render(<GuestRequestBar />));
    act(() => {
      useGuestRequestStore.setState({ cooldownUntil: { call_waiter: Date.now() + 42_000 } });
    });
    const alert = host.querySelector('.guest-request-error');
    expect(alert?.textContent).toContain('42 s');
    // A per-second countdown must not be a live alert, or screen readers repeat it every tick.
    expect(alert?.getAttribute('role')).toBeNull();
    expect(callButton().disabled).toBe(true);
    expect(callButton().textContent).toBe('Pozovi konobara');

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(host.querySelector('.guest-request-error')?.textContent).toContain('32 s');

    await act(async () => {
      vi.advanceTimersByTime(33_000);
    });
    expect(host.querySelector('.guest-request-error')).toBeNull();
    expect(callButton().disabled).toBe(false);
  });
});
