import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

vi.mock('@/hooks/useBoardSync', () => ({ useBoardSync: vi.fn() }));

import { Station } from './Station';

function renderStation() {
  return render(
    <MemoryRouter initialEntries={['/station/st-1']}>
      <Routes>
        <Route path="/station/:stationId" element={<Station />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('Station offline', () => {
  beforeEach(() => {
    useKDSStore.setState({ orders: [], isConnected: false, lastUpdatedAt: null } as never);
    useSettingsStore.setState({ locationId: 'loc-1', fullscreen: false });
  });

  it('keeps orders visible and marks them stale with the last sync time while offline', () => {
    useKDSStore.setState({
      orders: [
        {
          orderId: 'o1',
          orderNumber: '1',
          status: 'sent',
          type: 'normal',
          elapsedSeconds: 5,
          items: [],
          readyItems: [],
        },
      ],
      isConnected: false,
      lastUpdatedAt: new Date('2026-12-13T10:15:30').getTime(),
    } as never);
    renderStation();
    expect(screen.getByText('Bez veze')).toBeInTheDocument();
    // Station also renders the sr-only new-order announcer (role=status), so target the stale notice by text.
    expect(screen.getByText(/zastarjeli/)).toHaveTextContent(/zastarjeli.*10:15:30/);
    expect(screen.getByText('#1')).toBeInTheDocument();
  });

  it('shows no stale notice while connected', () => {
    useKDSStore.setState({ isConnected: true, lastUpdatedAt: Date.now() } as never);
    renderStation();
    expect(screen.queryByText(/zastarjeli/)).toBeNull();
  });
});

describe('Station', () => {
  it('links to the Expo screen', () => {
    render(
      <MemoryRouter initialEntries={['/station/st-1']}>
        <Routes>
          <Route path="/station/:stationId" element={<Station />} />
        </Routes>
      </MemoryRouter>
    );
    expect(screen.getByRole('link', { name: 'Expo' })).toHaveAttribute('href', '/expo');
  });

  it('renders no <main> of its own (Layout supplies the only one)', () => {
    useKDSStore.setState({
      orders: [
        {
          orderId: 'o1',
          orderNumber: '1',
          status: 'sent',
          type: 'normal',
          elapsedSeconds: 5,
          items: [],
          readyItems: [],
        },
      ],
      isConnected: true,
      lastUpdatedAt: Date.now(),
    } as never);
    renderStation();
    expect(screen.getByText('#1')).toBeInTheDocument();
    expect(screen.queryByRole('main')).toBeNull();
  });
});
