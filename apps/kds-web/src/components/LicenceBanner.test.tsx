import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { LicenceBanner } from './LicenceBanner';
import { useKDSStore } from '@/stores/kdsStore';
import { licenceApi } from '@/api/endpoints';
import {
  LICENCE_RECHECK_MIN_INTERVAL_MS,
  LICENCE_STATUS_POLL_INTERVAL_MS,
  type LicenceLock,
} from '@/utils/licenceLock';
import stationCss from '@/routes/Station.module.css';

vi.mock('@/api/endpoints', () => ({ licenceApi: { status: vi.fn() } }));

const status = licenceApi.status as ReturnType<typeof vi.fn>;
const NOW = 1_000_000;
const banner = () => screen.getByTestId('licence-banner');
const bannerText = () => banner().textContent;

const EXPIRED_READABLE =
  'Licenca je istekla. Postojeće narudžbe možete pregledati i završavati; nove narudžbe i izmene su zaključane.';
const EXPIRED_UNREAD = 'Licenca je istekla. Obratite se podršci.';
const NONE = 'Licenca nije aktivirana. Obratite se podršci.';
const BLOCKED = 'Licenca je blokirana. Obratite se podršci.';
const UNKNOWN = 'Licenca ne dozvoljava ovu radnju. Obratite se podršci.';

describe('LicenceBanner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useKDSStore.setState({ licenceLocked: null, licenceRecheckSeq: 0 });
  });

  it('is an always-mounted, empty, polite status region while the licence is fine', async () => {
    status.mockResolvedValue({ state: 'VALID' });
    render(<LicenceBanner now={NOW} boardLoaded />);
    await waitFor(() => expect(status).toHaveBeenCalled());
    expect(bannerText()).toBe('');
    expect(banner()).toHaveAttribute('role', 'status');
    expect(banner()).toHaveAttribute('aria-live', 'polite');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('EXPIRED with a loaded board promises reading and finishing, as a warning', async () => {
    status.mockResolvedValue({ state: 'EXPIRED' });
    render(<LicenceBanner now={NOW} boardLoaded />);
    await waitFor(() => expect(bannerText()).toBe(EXPIRED_READABLE));
    expect(banner()).toHaveClass(stationCss.warningText!);
    expect(banner()).not.toHaveClass(stationCss.errorText!);
  });

  it('EXPIRED without a loaded board promises nothing', async () => {
    status.mockResolvedValue({ state: 'EXPIRED' });
    render(<LicenceBanner now={NOW} boardLoaded={false} />);
    await waitFor(() => expect(bannerText()).toBe(EXPIRED_UNREAD));
  });

  it.each<[LicenceLock, string]>([
    ['none', NONE],
    ['blocked', BLOCKED],
    ['unknown', UNKNOWN],
  ])('a %s lock promises nothing, even with a loaded board', (lock, text) => {
    status.mockReturnValue(new Promise(() => {}));
    useKDSStore.setState({ licenceLocked: lock });
    render(<LicenceBanner now={NOW} boardLoaded />);
    expect(bannerText()).toBe(text);
  });

  it('NONE from the status says the licence was never activated', async () => {
    status.mockResolvedValue({ state: 'NONE' });
    render(<LicenceBanner now={NOW} boardLoaded />);
    await waitFor(() => expect(bannerText()).toBe(NONE));
  });

  it.each<LicenceLock>(['blocked', 'unknown'])(
    'EXPIRED from the status does not turn a %s 402 into a promise',
    async (lock) => {
      status.mockResolvedValue({ state: 'EXPIRED' });
      useKDSStore.setState({ licenceLocked: lock });
      render(<LicenceBanner now={NOW} boardLoaded />);
      await waitFor(() => expect(status).toHaveBeenCalledTimes(1));
      await act(async () => {});
      expect(useKDSStore.getState().licenceLocked).toBe(lock);
    }
  );

  it.each(['VALID', 'GRACE'])('%s lifts an existing lock (licence renewed)', async (state) => {
    useKDSStore.setState({ licenceLocked: 'blocked' });
    status.mockResolvedValue({ state });
    render(<LicenceBanner now={NOW} boardLoaded />);
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBeNull());
    expect(bannerText()).toBe('');
  });

  it.each([
    ['an HTML fallback page', '<!doctype html><html></html>'],
    ['a body without state', {}],
    ['an unknown state name', { state: 'SUSPENDED' }],
    ['an empty body', null],
  ])('%s changes nothing, in either direction', async (_label, body) => {
    status.mockResolvedValue(body);
    useKDSStore.setState({ licenceLocked: 'expired' });
    const { unmount } = render(<LicenceBanner now={NOW} boardLoaded />);
    await waitFor(() => expect(status).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
    unmount();

    useKDSStore.setState({ licenceLocked: null });
    render(<LicenceBanner now={NOW} boardLoaded />);
    await waitFor(() => expect(status).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(useKDSStore.getState().licenceLocked).toBeNull();
  });

  it('a failed status read changes nothing, in either direction', async () => {
    status.mockRejectedValue(new Error('Network Error'));
    useKDSStore.setState({ licenceLocked: 'expired' });
    const { unmount } = render(<LicenceBanner now={NOW} boardLoaded />);
    await waitFor(() => expect(status).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
    unmount();

    useKDSStore.setState({ licenceLocked: null });
    render(<LicenceBanner now={NOW} boardLoaded />);
    await waitFor(() => expect(status).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(useKDSStore.getState().licenceLocked).toBeNull();
    expect(bannerText()).toBe('');
  });

  it('re-reads the status every 5 minutes of the screen clock, not on every tick', async () => {
    status.mockResolvedValue({ state: 'EXPIRED' });
    const { rerender } = render(<LicenceBanner now={NOW} boardLoaded />);
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBe('expired'));
    expect(status).toHaveBeenCalledTimes(1);

    rerender(<LicenceBanner now={NOW + 1000} boardLoaded />);
    rerender(<LicenceBanner now={NOW + LICENCE_STATUS_POLL_INTERVAL_MS - 1} boardLoaded />);
    expect(status).toHaveBeenCalledTimes(1);

    status.mockResolvedValue({ state: 'VALID' });
    rerender(<LicenceBanner now={NOW + LICENCE_STATUS_POLL_INTERVAL_MS} boardLoaded />);
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBeNull());
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('a success under the lock re-reads the status early, at most once a minute', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      status.mockResolvedValue({ state: 'EXPIRED' });
      render(<LicenceBanner now={NOW} boardLoaded />);
      await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBe('expired'));
      expect(status).toHaveBeenCalledTimes(1);

      // Within the minute after the last read: no extra read.
      act(() => useKDSStore.getState().recheckLicenceIfLocked());
      expect(status).toHaveBeenCalledTimes(1);

      // A minute later the licence was renewed: the next success lifts the banner at once,
      // not at the 5-minute re-read.
      vi.advanceTimersByTime(LICENCE_RECHECK_MIN_INTERVAL_MS);
      status.mockResolvedValue({ state: 'VALID' });
      act(() => useKDSStore.getState().recheckLicenceIfLocked());
      await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBeNull());
      expect(status).toHaveBeenCalledTimes(2);

      // Without a lock a success asks for nothing.
      vi.advanceTimersByTime(LICENCE_RECHECK_MIN_INTERVAL_MS);
      act(() => useKDSStore.getState().recheckLicenceIfLocked());
      expect(status).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a 402 re-reads the status early too', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      status.mockResolvedValue({ state: 'VALID' });
      render(<LicenceBanner now={NOW} boardLoaded />);
      await waitFor(() => expect(status).toHaveBeenCalledTimes(1));
      vi.advanceTimersByTime(LICENCE_RECHECK_MIN_INTERVAL_MS);
      status.mockResolvedValue({ state: 'EXPIRED' });
      act(() => useKDSStore.getState().lockLicence('expired'));
      await waitFor(() => expect(status).toHaveBeenCalledTimes(2));
    } finally {
      vi.useRealTimers();
    }
  });
});
