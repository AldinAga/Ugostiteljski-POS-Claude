import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { LicenceBanner } from './LicenceBanner';
import { useKDSStore } from '@/stores/kdsStore';
import { licenceApi } from '@/api/endpoints';

vi.mock('@/api/endpoints', () => ({ licenceApi: { status: vi.fn() } }));
vi.mock('@/hooks/useInterval', () => ({ useInterval: vi.fn() }));

const status = licenceApi.status as ReturnType<typeof vi.fn>;

describe('LicenceBanner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useKDSStore.setState({ licenceLocked: false, licenceExpired: false });
  });

  it.each(['EXPIRED', 'NONE'])(
    'says so as information when /licence/status is %s',
    async (state) => {
      status.mockResolvedValue({ state });
      render(<LicenceBanner />);
      const note = await screen.findByRole('status');
      expect(note.textContent).toContain('Licenca je istekla, kontaktirajte vlasnika');
      expect(screen.queryByRole('alert')).toBeNull();
    }
  );

  it.each(['VALID', 'GRACE'])('shows nothing when the licence is %s', async (state) => {
    status.mockResolvedValue({ state });
    render(<LicenceBanner />);
    await waitFor(() => expect(status).toHaveBeenCalled());
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a failed status read does not claim the licence expired', async () => {
    status.mockRejectedValue(new Error('Network Error'));
    render(<LicenceBanner />);
    await waitFor(() => expect(status).toHaveBeenCalled());
    expect(useKDSStore.getState().licenceExpired).toBe(false);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('a 402 on an action is an alert, and wins over the notice', async () => {
    status.mockResolvedValue({ state: 'EXPIRED' });
    useKDSStore.setState({ licenceLocked: true });
    render(<LicenceBanner />);
    expect((await screen.findByRole('alert')).textContent).toContain('Licenca je istekla');
    expect(screen.queryByRole('status')).toBeNull();
  });
});
