import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const sync = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('@/hooks/useExpoSync', () => ({ useExpoSync: () => sync.value }));
vi.mock('@/utils/sound', () => ({ playAlertSound: vi.fn() }));

import { Expo } from './Expo';
import { useSettingsStore } from '@/stores/settingsStore';
import { CONNECTION_LOSS_THRESHOLD_MS as T } from '@/hooks/useConnectionLossAlert';
import { playAlertSound } from '@/utils/sound';

const setSync = (over: Record<string, unknown>) => {
  sync.value = { orders: [], error: null, loading: false, lastUpdatedAt: 1, ...over };
};
const ui = () => (
  <MemoryRouter>
    <Expo />
  </MemoryRouter>
);
const banner = () => screen.queryByText(/Veza sa serverom je prekinuta/);

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(playAlertSound).mockClear();
  useSettingsStore.setState({ locationId: 'loc-1', fullscreen: false, soundEnabled: true });
  setSync({});
});
afterEach(() => vi.useRealTimers());

describe('Expo connection loss', () => {
  it('raises the banner, retry button and alarm only after the threshold', () => {
    setSync({ error: 'Nema veze sa serverom.' });
    render(ui());
    act(() => void vi.advanceTimersByTime(T - 1));
    expect(banner()).toBeNull();
    act(() => void vi.advanceTimersByTime(1));
    expect(banner()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pokušaj ponovo' })).toBeInTheDocument();
    expect(playAlertSound).toHaveBeenCalledTimes(1);
  });

  it('clears when the poll works again', () => {
    setSync({ error: 'Nema veze sa serverom.' });
    const { rerender } = render(ui());
    act(() => void vi.advanceTimersByTime(T));
    expect(banner()).toBeInTheDocument();
    setSync({});
    rerender(ui());
    expect(banner()).toBeNull();
  });

  it('under the licence lock (no error) there is no banner and no alarm', () => {
    setSync({ refused: true });
    render(ui());
    act(() => void vi.advanceTimersByTime(T * 2));
    expect(banner()).toBeNull();
    expect(playAlertSound).not.toHaveBeenCalled();
  });
});
