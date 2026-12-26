import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { boardApi } from '@/api/endpoints';
import type { BoardResponse } from '@/types/kds';

// Split bill / plaćanje po stavkama: plaćena stavka koja je još u pripremi mora ostati na
// ekranu i moći da se bump-uje. Vidi docs/analysis/kds-split-bill-impact.md.
vi.mock('@/hooks/useBoardSync', () => ({ useBoardSync: vi.fn(() => ({ readRefused: false })) }));
vi.mock('@/api/endpoints', () => ({
  boardApi: { bump: vi.fn().mockResolvedValue({}), recall: vi.fn(), get: vi.fn() },
}));

import { Station } from '@/routes/Station';

// Server (getBoard) ne šalje nikakvo "plaćeno" polje na stavci; paidMinor/totalMinor su ovde
// dodati na narudžbu da bi test pokrio i budući backend koji bi ih proslijedio.
function boardWithPaidPreparingItem(orderStatus: string): BoardResponse {
  return {
    station: { id: 'st-1', code: 'K', name: 'Kuhinja' },
    orders: [
      {
        orderId: 'o1',
        orderNumber: '7',
        status: orderStatus,
        type: 'normal',
        guestCount: 2,
        tableId: null,
        tableName: 'Sto 3',
        areaName: null,
        note: null,
        openedAt: new Date().toISOString(),
        elapsedSeconds: 30,
        slaState: 'ok',
        paidMinor: 100000,
        totalMinor: 200000,
        items: [
          {
            id: 'i1',
            productName: 'Pica Margarita',
            variantName: null,
            quantity: 1,
            status: 'preparing',
            kitchenStation: 'K',
            note: null,
            seatNumber: null,
            course: 1,
            displayOrder: 1,
            sentAt: null,
            elapsedSeconds: 30,
            slaState: 'ok',
            paid: true,
            modifiers: [],
          },
        ],
        readyItems: [],
      },
    ],
  } as unknown as BoardResponse;
}

function renderStation() {
  return render(
    <MemoryRouter initialEntries={['/station/st-1']}>
      <Routes>
        <Route path="/station/:stationId" element={<Station />} />
      </Routes>
    </MemoryRouter>
  );
}

describe.each(['in_progress', 'closed'])(
  'plaćena stavka u pripremi (status narudžbe: %s)',
  (orderStatus) => {
    beforeEach(() => {
      vi.clearAllMocks();
      useKDSStore.setState({
        stationId: 'st-1',
        locationId: 'loc-1',
        orders: [],
        bumpingIds: [],
        lastUpdatedAt: null,
        isConnected: true,
      } as never);
      useSettingsStore.setState({ locationId: 'loc-1', fullscreen: false });
    });

    it('ostaje u store-u i na ekranu stanice nakon board:sync', () => {
      useKDSStore.getState().setBoard(boardWithPaidPreparingItem(orderStatus));

      expect(useKDSStore.getState().orders[0]!.items.map((i) => i.id)).toEqual(['i1']);
      renderStation();
      expect(screen.getByText('Pica Margarita')).toBeInTheDocument();
    });

    it('može da se bump-uje u ready i ostaje do server-potvrde', async () => {
      useKDSStore.getState().setBoard(boardWithPaidPreparingItem(orderStatus));

      await useKDSStore.getState().bumpItem('o1', 'i1', 'ready');

      expect(boardApi.bump).toHaveBeenCalledWith('i1', { orderId: 'o1', toStatus: 'ready' });
      expect(useKDSStore.getState().orders[0]!.items[0]!.status).toBe('ready');
    });
  }
);
