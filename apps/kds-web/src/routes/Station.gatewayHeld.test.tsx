import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';
// Written by the REAL gateway (site-gateway kds-cancelled-item-sync-failed.test.ts, toMatchFileSnapshot):
// a mirrored item of a closed order (ignored transition_not_allowed) and one of an order the cloud
// does not know (order_not_found), held in an order of their own next to a live order.
import localBoard from '../test/fixtures/gateway-held-board.local.json';
import cloudBoard from '../test/fixtures/gateway-held-board.cloud.json';

vi.mock('@/hooks/useBoardSync', () => ({ useBoardSync: vi.fn(() => ({ readRefused: false })) }));
vi.mock('@/api/endpoints', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/endpoints')>()),
  licenceApi: { status: () => new Promise(() => {}) },
}));

import { Station } from './Station';

describe('Station with the gateway held-item board (contract with site-gateway #442)', () => {
  beforeEach(() => {
    useSettingsStore.setState({ locationId: 'loc-1', fullscreen: false });
    useKDSStore.setState({
      // The route's station: another one would be a first load and clear the board set below.
      stationId: 'grill',
      orders: [],
      pendingBumps: {},
      queuedBumps: {},
      isConnected: true,
      lastUpdatedAt: Date.now(),
      licenceLocked: null,
      readFailed: false,
      cachedAt: null,
    } as never);
  });

  it.each([
    ['local', localBoard],
    ['cloud', cloudBoard],
  ])(
    '%s board: each reason has its text, no button, and the held items are not counted',
    (_s, b) => {
      useKDSStore.getState().setBoard(b as never);
      const { container } = render(
        <MemoryRouter initialEntries={['/station/grill']}>
          <Routes>
            <Route path="/station/:stationId" element={<Station />} />
          </Routes>
        </MemoryRouter>
      );
      const held = [...container.querySelectorAll<HTMLElement>('[data-off-board="true"]')];
      expect(held).toHaveLength(2);
      expect(held[0]).toHaveTextContent('Jelo aaaa');
      expect(held[0]).toHaveTextContent('Stavka je otkazana ili je narudžba zatvorena');
      expect(held[1]).toHaveTextContent('Jelo cccc');
      expect(held[1]).toHaveTextContent('Oblak ne poznaje ovu narudžbu');
      for (const row of held) expect(within(row).queryByRole('button')).toBeNull();
      // Only the live order (#62, one item) is work.
      expect(screen.getByText(/Narudžbe:/)).toHaveTextContent('Narudžbe: 1');
      expect(screen.getByText(/Stavke:/)).toHaveTextContent('Stavke: 1');
      expect(screen.getByText('#61')).toBeInTheDocument();
      expect(screen.getByText('#62')).toBeInTheDocument();
    }
  );
});
