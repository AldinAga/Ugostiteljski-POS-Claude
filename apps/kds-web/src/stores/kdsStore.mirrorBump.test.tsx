import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useKDSStore } from '@/stores/kdsStore';
import { boardApi } from '@/api/endpoints';
import { OrderCard } from '@/components/OrderCard';
import type { BoardItem, BoardOrder } from '@/types/kds';

// site-gateway #420: a bump of a mirrored item while the cloud is cut off is queued on the gateway
// and answered 202 pendingSync, like a local item. If the cloud later refuses it, the board carries
// syncFailed with a short code in syncFailedReason.
vi.mock('@/api/endpoints', () => ({
  boardApi: { bump: vi.fn(), recall: vi.fn(), get: vi.fn() },
}));

const bump = vi.mocked(boardApi.bump);

function item(extra: Partial<BoardItem> = {}): BoardItem {
  return {
    id: 'i1',
    productName: 'Jelo',
    variantName: null,
    quantity: 1,
    status: 'sent',
    kitchenStation: 'K',
    note: null,
    seatNumber: null,
    course: null,
    displayOrder: null,
    sentAt: null,
    elapsedSeconds: 30,
    slaState: 'ok',
    modifiers: [],
    mirrored: true,
    ...extra,
  };
}

function order(items: BoardItem[]): BoardOrder {
  return {
    orderId: 'o1',
    orderNumber: 'O1',
    status: 'sent',
    type: 'normal',
    guestCount: null,
    tableId: null,
    tableName: 'Sto 1',
    areaName: null,
    note: null,
    openedAt: '2026-12-22T10:00:00Z',
    elapsedSeconds: 30,
    slaState: 'ok',
    items,
    readyItems: [],
  };
}

const localBoard = (items: BoardItem[]) =>
  ({
    station: { id: 'st-1', code: 'K', name: 'Kuhinja' },
    orders: [order(items)],
    source: 'local',
  }) as never;

// The gateway's 202 body for a queued mirrored bump (kds-local-routes.ts, case 'accepted').
const ACCEPTED = {
  itemId: 'i1',
  orderId: 'o1',
  status: 'preparing',
  revision: 1,
  pendingSync: true,
  syncFailed: false,
  syncFailedReason: null,
  source: 'local',
  licenceLock: null,
};

const firstItem = () => useKDSStore.getState().orders[0]!.items[0]!;
const renderCard = () => render(<OrderCard order={useKDSStore.getState().orders[0]!} />);
const button = () => screen.getByRole('button');

beforeEach(() => {
  bump.mockReset();
  useKDSStore.setState({
    stationId: 'st-1',
    locationId: 'loc-1',
    orders: [],
    bumpingIds: [],
    pendingBumps: {},
    queuedBumps: {},
    licenceLocked: null,
    licenceLockFromGateway: false,
    boardSource: 'local',
    error: null,
  } as never);
  useKDSStore.getState().setBoard(localBoard([item()]));
});

describe('bump button of a mirrored item on the local board', () => {
  it('is enabled, with the same label as any other item', () => {
    renderCard();
    expect(button()).toBeEnabled();
    expect(button()).not.toHaveAttribute('aria-disabled');
    expect(button()).not.toHaveAttribute('title');
    expect(button()).toHaveAttribute('aria-label', 'Start stavku Jelo');
  });

  it('a tap sends the bump to the gateway', async () => {
    bump.mockResolvedValue(ACCEPTED as never);
    renderCard();
    await act(async () => {
      fireEvent.click(button());
    });
    expect(bump).toHaveBeenCalledWith('i1', { orderId: 'o1', toStatus: 'preparing' });
  });
});

describe('202 pendingSync for a mirrored item', () => {
  it('is held over an older board and marked as waiting, with no rollback', async () => {
    bump.mockResolvedValue(ACCEPTED as never);
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    const st = useKDSStore.getState();
    expect(st.queuedBumps.i1?.to).toBe('preparing');
    expect(st.bumpingIds).toEqual([]);
    expect(st.error).toBeNull();
    expect(firstItem().status).toBe('preparing');

    // The next local board still carries the mirror's old status.
    useKDSStore.getState().setBoard(localBoard([item()]));
    expect(firstItem()).toMatchObject({ status: 'preparing', pendingSync: true });
    renderCard();
    expect(screen.getByText(/čeka oblak/)).toBeInTheDocument();
    expect(button()).toHaveAttribute('aria-label', 'Gotovo stavku Jelo');
  });

  it('a later syncFailed releases the hold: the gateway status and the reason show', async () => {
    bump.mockResolvedValue(ACCEPTED as never);
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    useKDSStore
      .getState()
      .setBoard(localBoard([item({ syncFailed: true, syncFailedReason: 'no_kitchen_ticket' })]));
    expect(useKDSStore.getState().queuedBumps).toEqual({});
    expect(firstItem().status).toBe('sent');
    renderCard();
    expect(screen.getByText('Oblak je odbio: oblak nema kuhinjski nalog')).toBeInTheDocument();
    expect(screen.queryByText(/čeka oblak/)).not.toBeInTheDocument();
    // The gateway takes a new tap as a new event, so the button stays usable.
    expect(button()).toBeEnabled();
  });
});

describe('syncFailedReason of a mirrored bump (gateway codes, no gateway text)', () => {
  it.each([
    ['transition_not_allowed', 'oblak ne dozvoljava ovu promenu'],
    ['no_kitchen_ticket', 'oblak nema kuhinjski nalog'],
    ['Cloud sync endpoint returned 409: no_kitchen_ticket', 'oblak nema kuhinjski nalog'],
    ['invalid_payload', 'oblak nije razumeo promenu'],
    ['order_not_found', 'oblak ne zna za narudžbu'],
    ['item_cancelled', 'stavka je otkazana'],
  ])('%s reads as "%s", never the raw code', (reason, text) => {
    useKDSStore
      .getState()
      .setBoard(localBoard([item({ syncFailed: true, syncFailedReason: reason })]));
    renderCard();
    expect(screen.getByText(`Oblak je odbio: ${text}`)).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(reason))).not.toBeInTheDocument();
  });
});
