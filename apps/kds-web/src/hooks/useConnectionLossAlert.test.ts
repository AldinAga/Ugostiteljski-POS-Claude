import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useConnectionLossAlert, CONNECTION_LOSS_THRESHOLD_MS } from './useConnectionLossAlert';
import { useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { playAlertSound } from '@/utils/sound';

vi.mock('@/utils/sound', () => ({ playAlertSound: vi.fn() }));

const T = CONNECTION_LOSS_THRESHOLD_MS;

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(playAlertSound).mockClear();
  useSettingsStore.setState({ soundEnabled: true });
  useKDSStore.setState({ wsConnected: true });
});
afterEach(() => vi.useRealTimers());

describe('useConnectionLossAlert', () => {
  it('stays quiet for a short drop and raises the alert only after the threshold', () => {
    const { result } = renderHook(() => useConnectionLossAlert(true));
    act(() => useKDSStore.setState({ wsConnected: false }));
    act(() => void vi.advanceTimersByTime(T - 1));
    expect(result.current).toBe(false);
    expect(playAlertSound).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(1));
    expect(result.current).toBe(true);
    expect(playAlertSound).toHaveBeenCalledTimes(1);
  });

  it('a reconnect before the threshold cancels it', () => {
    const { result } = renderHook(() => useConnectionLossAlert(true));
    act(() => useKDSStore.setState({ wsConnected: false }));
    act(() => void vi.advanceTimersByTime(T - 1));
    act(() => useKDSStore.setState({ wsConnected: true }));
    act(() => void vi.advanceTimersByTime(T * 2));
    expect(result.current).toBe(false);
    expect(playAlertSound).not.toHaveBeenCalled();
  });

  it('clears when the link returns', () => {
    const { result } = renderHook(() => useConnectionLossAlert(true));
    act(() => useKDSStore.setState({ wsConnected: false }));
    act(() => void vi.advanceTimersByTime(T));
    expect(result.current).toBe(true);
    act(() => useKDSStore.setState({ wsConnected: true }));
    expect(result.current).toBe(false);
  });

  it('is visible but silent when the sound switch is off', () => {
    useSettingsStore.setState({ soundEnabled: false });
    const { result } = renderHook(() => useConnectionLossAlert(true));
    act(() => useKDSStore.setState({ wsConnected: false }));
    act(() => void vi.advanceTimersByTime(T));
    expect(result.current).toBe(true);
    expect(playAlertSound).not.toHaveBeenCalled();
  });

  it('does nothing while inactive (no station selected)', () => {
    const { result } = renderHook(() => useConnectionLossAlert(false));
    act(() => useKDSStore.setState({ wsConnected: false }));
    act(() => void vi.advanceTimersByTime(T * 2));
    expect(result.current).toBe(false);
  });
});
