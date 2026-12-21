import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { LicenceBanner } from './LicenceBanner';
import { useKDSStore } from '@/stores/kdsStore';
import { licenceApi } from '@/api/endpoints';
import { LICENCE_STATUS_POLL_INTERVAL_MS } from '@/utils/licenceLock';
import stationCss from '@/routes/Station.module.css';

vi.mock('@/api/endpoints', () => ({ licenceApi: { status: vi.fn() } }));

const status = licenceApi.status as ReturnType<typeof vi.fn>;
const NOW = 1_000_000;
const alertText = () => screen.getByRole('alert').textContent;

describe('LicenceBanner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useKDSStore.setState({ licenceLocked: null });
  });

  it('is an always-mounted, empty alert region while the licence is fine', async () => {
    status.mockResolvedValue({ state: 'VALID' });
    render(<LicenceBanner now={NOW} />);
    await waitFor(() => expect(status).toHaveBeenCalled());
    expect(alertText()).toBe('');
  });

  it('EXPIRED says the licence expired, neutrally and as a warning, not an error', async () => {
    status.mockResolvedValue({ state: 'EXPIRED' });
    render(<LicenceBanner now={NOW} />);
    await waitFor(() =>
      expect(alertText()).toBe(
        'Licenca je istekla. Nove narudžbe i izmene su zaključane. Obratite se podršci.'
      )
    );
    expect(screen.getByRole('alert')).toHaveClass(stationCss.warningText!);
    expect(screen.getByRole('alert')).not.toHaveClass(stationCss.errorText!);
  });

  it('NONE says the licence was never activated, not that it expired', async () => {
    status.mockResolvedValue({ state: 'NONE' });
    render(<LicenceBanner now={NOW} />);
    await waitFor(() =>
      expect(alertText()).toBe(
        'Licenca nije aktivirana. Nove narudžbe i izmene su zaključane. Obratite se podršci.'
      )
    );
  });

  it('a 402 with no_entitlement reads as "not activated" too', () => {
    status.mockReturnValue(new Promise(() => {}));
    useKDSStore.setState({ licenceLocked: 'none' });
    render(<LicenceBanner now={NOW} />);
    expect(alertText()).toContain('Licenca nije aktivirana.');
  });

  it.each(['VALID', 'GRACE'])('%s lifts an existing lock (licence renewed)', async (state) => {
    useKDSStore.setState({ licenceLocked: 'expired' });
    status.mockResolvedValue({ state });
    render(<LicenceBanner now={NOW} />);
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBeNull());
    expect(alertText()).toBe('');
  });

  it.each([
    ['an HTML fallback page', '<!doctype html><html></html>'],
    ['a body without state', {}],
    ['an unknown state name', { state: 'SUSPENDED' }],
    ['an empty body', null],
  ])('%s changes nothing, in either direction', async (_label, body) => {
    status.mockResolvedValue(body);
    useKDSStore.setState({ licenceLocked: 'expired' });
    const { unmount } = render(<LicenceBanner now={NOW} />);
    await waitFor(() => expect(status).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
    unmount();

    useKDSStore.setState({ licenceLocked: null });
    render(<LicenceBanner now={NOW} />);
    await waitFor(() => expect(status).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(useKDSStore.getState().licenceLocked).toBeNull();
  });

  it('a failed status read changes nothing, in either direction', async () => {
    status.mockRejectedValue(new Error('Network Error'));
    useKDSStore.setState({ licenceLocked: 'expired' });
    const { unmount } = render(<LicenceBanner now={NOW} />);
    await waitFor(() => expect(status).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
    unmount();

    useKDSStore.setState({ licenceLocked: null });
    render(<LicenceBanner now={NOW} />);
    await waitFor(() => expect(status).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(useKDSStore.getState().licenceLocked).toBeNull();
    expect(alertText()).toBe('');
  });

  it('re-reads the status every 5 minutes of the screen clock, not on every tick', async () => {
    status.mockResolvedValue({ state: 'EXPIRED' });
    const { rerender } = render(<LicenceBanner now={NOW} />);
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBe('expired'));
    expect(status).toHaveBeenCalledTimes(1);

    rerender(<LicenceBanner now={NOW + 1000} />);
    rerender(<LicenceBanner now={NOW + LICENCE_STATUS_POLL_INTERVAL_MS - 1} />);
    expect(status).toHaveBeenCalledTimes(1);

    status.mockResolvedValue({ state: 'VALID' });
    rerender(<LicenceBanner now={NOW + LICENCE_STATUS_POLL_INTERVAL_MS} />);
    await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBeNull());
    expect(status).toHaveBeenCalledTimes(2);
  });
});
