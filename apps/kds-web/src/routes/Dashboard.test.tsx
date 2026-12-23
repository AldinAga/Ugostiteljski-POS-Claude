import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const stations = vi.hoisted(() => ({ getAll: vi.fn() }));
vi.mock('@/api/endpoints', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/endpoints')>()),
  stationApi: stations,
}));

import { Dashboard } from './Dashboard';
import { useSettingsStore } from '@/stores/settingsStore';
import { useKDSStore } from '@/stores/kdsStore';

function renderDashboard() {
  return render(
    <MemoryRouter initialEntries={['/dashboard']}>
      <Routes>
        <Route path="/dashboard" element={<Dashboard />} />
        <Route path="/station/:stationId" element={<div>BOARD</div>} />
      </Routes>
    </MemoryRouter>
  );
}

const list = [
  { id: 'st-1', code: 'GRILL', name: 'Roštilj', isActive: true },
  { id: 'st-2', code: 'COLD', name: 'Hladna kuhinja', isActive: true },
];

beforeEach(() => {
  vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
  stations.getAll.mockReset().mockResolvedValue(list);
  useSettingsStore.setState({ locationId: 'loc-1', kitchenStationId: null });
  useKDSStore.setState({ licenceLocked: null, licenceLockFromGateway: false, stationMounts: 0 });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('kitchen screen station (gateway mode)', () => {
  it('station from the claim opens its board', async () => {
    useSettingsStore.setState({ kitchenStationId: 'st-2' });
    renderDashboard();
    expect(await screen.findByText('BOARD')).toBeInTheDocument();
    expect(stations.getAll).not.toHaveBeenCalled();
  });

  it('links to the Expo screen', async () => {
    renderDashboard();
    expect(await screen.findByRole('link', { name: 'Expo' })).toHaveAttribute('href', '/expo');
  });

  it('without station shows Izaberite stanicu', async () => {
    renderDashboard();
    expect(await screen.findByRole('heading', { name: 'Izaberite stanicu' })).toBeInTheDocument();
    expect(await screen.findByText('Roštilj')).toBeInTheDocument();
    expect(screen.queryByText(/VITE_KDS_LOCATION_ID/)).not.toBeInTheDocument();
  });

  it('a cloud out of reach shows the Serbian board message, not a generic failure', async () => {
    stations.getAll.mockRejectedValue({
      response: {
        status: 503,
        data: {
          statusCode: 503,
          code: 'FST_REPLY_FROM_SERVICE_UNAVAILABLE',
          error: 'Service Unavailable',
          message: 'Service Unavailable',
        },
      },
    });
    renderDashboard();
    expect(
      await screen.findByText(
        'Nema veze sa oblakom. Porudžbine se prikazuju čim se internet vrati.'
      )
    ).toBeInTheDocument();
  });

  describe("the gateway's generic 423 on the station list", () => {
    const locked = {
      response: {
        status: 423,
        data: { error: 'Locked', reason: 'cancelled', reasonCode: 'ENTITLEMENT_EXPIRED' },
      },
    };

    it('is a licence lock, not a load failure', async () => {
      stations.getAll.mockRejectedValue(locked);
      renderDashboard();
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Licenca je istekla. Obratite se podršci.'
      );
      expect(screen.queryByText('Nije moguće učitati stanice.')).toBeNull();
      expect(useKDSStore.getState().licenceLocked).toBe('expired');
      // No station board is mounted to lift a gateway lock, so the status read keeps it.
      expect(useKDSStore.getState().licenceLockFromGateway).toBe(false);
    });

    it('the KDS gate 423 of a cancelled subscription says blokirana', async () => {
      stations.getAll.mockRejectedValue({
        response: {
          status: 423,
          data: {
            statusCode: 423,
            code: 'KDS_LICENCE_LOCKED',
            message: 'x',
            reasonCode: 'ENTITLEMENT_EXPIRED',
            plainExpiry: false,
          },
        },
      });
      renderDashboard();
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Licenca je blokirana. Obratite se podršci.'
      );
      expect(useKDSStore.getState().licenceLocked).toBe('blocked');
    });

    it('under a block the status read already set it says blokirana', async () => {
      useKDSStore.getState().setLicenceLocked('blocked');
      stations.getAll.mockRejectedValue(locked);
      renderDashboard();
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Licenca je blokirana. Obratite se podršci.'
      );
      expect(useKDSStore.getState().licenceLocked).toBe('blocked');
    });
  });

  it('keeps the choice on the screen and opens that board', async () => {
    renderDashboard();
    fireEvent.click(await screen.findByText('Hladna kuhinja'));
    await screen.findByText('BOARD');
    expect(useSettingsStore.getState().kitchenStationId).toBe('st-2');
  });

  it('does not offer an environment location when the claim brought none', async () => {
    useSettingsStore.setState({ locationId: '' });
    renderDashboard();
    await waitFor(() => expect(screen.getByText(/zatražite odobrenje ponovo/)).toBeInTheDocument());
    expect(stations.getAll).not.toHaveBeenCalled();
  });

  it('announces the loading state and a load failure to assistive technology', async () => {
    stations.getAll.mockReset().mockReturnValue(new Promise(() => {}));
    const { unmount } = renderDashboard();
    expect(await screen.findByRole('status')).toHaveTextContent('Učitavanje…');
    unmount();
    stations.getAll.mockReset().mockRejectedValue(new Error('boom'));
    renderDashboard();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });
});
