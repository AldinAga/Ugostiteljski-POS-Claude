import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QUEUED_BUMP_HOLD_MS, useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { boardApi } from '@/api/endpoints';
import type { BoardItem, BoardOrder, BoardResponse, ItemStatus } from '@/types/kds';

// KDS bez neta (docs/kds-offline-gateway-design.md 2.4, 2.6, 5): the site gateway queues every
// bump locally (202), answers a repeated one with 200 noop, and serves a board with optional
// fields. Everything here must also keep working against today's cloud, which sends none of them.
vi.mock('@/hooks/useBoardSync', () => ({ useBoardSync: vi.fn(() => ({ readRefused: false })) }));
vi.mock('@/api/endpoints', () => ({
  boardApi: { bump: vi.fn(), recall: vi.fn(), get: vi.fn() },
}));

import { Station } from '@/routes/Station';

const bump = vi.mocked(boardApi.bump);

function item(id: string, status: ItemStatus, extra: Partial<BoardItem> = {}): BoardItem {
  return {
    id,
    productName: `Jelo ${id}`,
    variantName: null,
    quantity: 1,
    status,
    kitchenStation: 'K',
    note: null,
    seatNumber: null,
    course: null,
    displayOrder: null,
    sentAt: null,
    elapsedSeconds: 30,
    slaState: 'ok',
    modifiers: [],
    ...extra,
  };
}

function order(orderId: string, items: BoardItem[], extra: Partial<BoardOrder> = {}): BoardOrder {
  return {
    orderId,
    orderNumber: orderId.toUpperCase(),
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
    ...extra,
  };
}

function board(...orders: BoardOrder[]): BoardResponse {
  return { station: { id: 'st-1', code: 'K', name: 'Kuhinja' }, orders };
}

const statusOf = (itemId: string) =>
  useKDSStore
    .getState()
    .orders.flatMap((o) => o.items)
    .find((i) => i.id === itemId)?.status;

beforeEach(() => {
  bump.mockReset();
  useKDSStore.setState({
    stationId: 'st-1',
    locationId: 'loc-1',
    orders: [],
    bumpingIds: [],
    pendingBumps: {},
    queuedBumps: {},
    lastUpdatedAt: null,
    licenceLocked: null,
    licenceRecheckSeq: 0,
    licenceLockSeq: 0,
    isConnected: true,
  } as never);
  useSettingsStore.setState({ locationId: 'loc-1', fullscreen: false });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('bump kroz lokalni red gateway-a', () => {
  const queued = { itemId: 'i1', orderId: 'o1', status: 'preparing', pendingSync: true };

  it('202: keeps the new status, and an older board snapshot does not undo it', async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockResolvedValue({ ...queued, source: 'local', revision: 2 });

    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    expect(statusOf('i1')).toBe('preparing');
    expect(useKDSStore.getState().bumpingIds).toEqual([]);

    // The cloud's WS snapshot (proxy mode) does not have the queued bump yet.
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    expect(statusOf('i1')).toBe('preparing');
  });

  it('202: lets go once the board shows the same or a further status', async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockResolvedValue(queued);
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');

    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'preparing')])));
    expect(useKDSStore.getState().queuedBumps).toEqual({});
    // Released: a later recall from the cloud shows, it is not masked by the old local target.
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    expect(statusOf('i1')).toBe('sent');
  });

  it('202: lets go when the item leaves the board', async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent'), item('i2', 'sent')])));
    bump.mockResolvedValue(queued);
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');

    useKDSStore.getState().setBoard(board(order('o1', [item('i2', 'sent')])));
    expect(useKDSStore.getState().queuedBumps).toEqual({});
  });

  it('202: lets go after the hold limit, so a bump the cloud ignored stops masking the board', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockResolvedValue(queued);
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');

    now.mockReturnValue(1_000_000 + QUEUED_BUMP_HOLD_MS - 1);
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    expect(statusOf('i1')).toBe('preparing');

    now.mockReturnValue(1_000_000 + QUEUED_BUMP_HOLD_MS);
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    expect(statusOf('i1')).toBe('sent');
  });

  it('202 then a failed second bump rolls back to the queued status, not below it', async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockResolvedValueOnce(queued);
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');

    let fail!: (e: unknown) => void;
    bump.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    const second = useKDSStore.getState().bumpItem('o1', 'i1', 'ready');
    // A stale snapshot lands while the second bump is in flight.
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    fail({ response: { status: 500, data: { code: 'KDS_LOCAL_WRITE_FAILED' } } });
    await second;

    expect(statusOf('i1')).toBe('preparing');
  });

  it('202 does not lift a licence lock: the local queue is not the cloud accepting a write', async () => {
    useKDSStore.setState({ licenceLocked: 'expired' } as never);
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockResolvedValue(queued);

    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
  });

  it('200 noop: takes the status the gateway reports (another screen got further)', async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockResolvedValue({ itemId: 'i1', orderId: 'o1', status: 'ready', noop: true });

    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    expect(statusOf('i1')).toBe('ready');
    expect(useKDSStore.getState().queuedBumps).toEqual({});
    expect(useKDSStore.getState().pendingBumps).toEqual({});
  });

  it('200 noop with a status the board cannot show keeps the tapped one', async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockResolvedValue({ itemId: 'i1', orderId: 'o1', status: 'cancelled', noop: true });

    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    expect(statusOf('i1')).toBe('preparing');
  });

  it.each([
    ['400', { response: { status: 400, data: { code: 'KDS_TRANSITION_NOT_ALLOWED' } } }],
    ['404', { response: { status: 404, data: { code: 'KDS_ITEM_NOT_FOUND' } } }],
    ['409', { response: { status: 409, data: { code: 'KDS_ORDER_CANCELLED' } } }],
    ['423', { response: { status: 423, data: { reasonCode: 'ENTITLEMENT_SUSPENDED' } } }],
    ['500', { response: { status: 500, data: { code: 'KDS_LOCAL_WRITE_FAILED' } } }],
    ['mreža', new Error('Network Error')],
  ])(
    '%s rolls back to the last status the server reported, nothing stays queued',
    async (_, err) => {
      useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
      bump.mockRejectedValue(err);

      await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
      expect(statusOf('i1')).toBe('sent');
      expect(useKDSStore.getState().queuedBumps).toEqual({});
    }
  );

  it("today's cloud (200 without gateway fields) keeps the old behaviour", async () => {
    useKDSStore.setState({ licenceLocked: 'expired' } as never);
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockResolvedValue(undefined);

    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    expect(statusOf('i1')).toBe('preparing');
    expect(useKDSStore.getState().queuedBumps).toEqual({});
    // Since #312 an accepted bump only asks for a status re-read; it does not lift the lock itself.
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
    expect(useKDSStore.getState().licenceRecheckSeq).toBe(1);
  });

  it('clearStation drops queued bumps', async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockResolvedValue(queued);
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');

    useKDSStore.getState().clearStation();
    expect(useKDSStore.getState().queuedBumps).toEqual({});
  });
});

function renderStation() {
  return render(
    <MemoryRouter initialEntries={['/station/st-1']}>
      <Routes>
        <Route path="/station/:stationId" element={<Station />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('lokalni broj narudžbe (V2) i neusklađena stavka', () => {
  it("shows 'L-12 · čeka oblak', then the cloud number in the same card, same place", () => {
    const local = order('o-a', [item('i1', 'sent')], {
      orderNumber: 'L-12',
      orderNumberPending: true,
      localOnly: true,
    });
    const other = order('o-b', [item('i2', 'sent')], { orderNumber: '7', elapsedSeconds: 60 });
    useKDSStore.getState().setBoard(board(local, other));
    renderStation();

    const before = screen.getByText('L-12').closest('article');
    expect(before).toHaveTextContent('L-12 · čeka oblak');
    const orderBefore = screen.getAllByRole('article');

    act(() =>
      useKDSStore
        .getState()
        .setBoard(board({ ...local, orderNumber: '143', orderNumberPending: false }, other))
    );

    const after = screen.getByText('#143').closest('article');
    expect(after).toBe(before);
    expect(after).not.toHaveTextContent('čeka oblak');
    expect(screen.queryByText('L-12')).not.toBeInTheDocument();
    expect(screen.getAllByRole('article')).toEqual(orderBefore);
  });

  it('a cloud order without the new fields renders exactly as before', () => {
    useKDSStore
      .getState()
      .setBoard(board(order('o-a', [item('i1', 'sent')], { orderNumber: '9' })));
    renderStation();
    expect(screen.getByText('#9')).toBeInTheDocument();
    expect(screen.queryByText(/čeka oblak/)).not.toBeInTheDocument();
  });

  it('marks an item the cloud has not confirmed with text, not only colour', () => {
    useKDSStore
      .getState()
      .setBoard(
        board(
          order('o-a', [item('i1', 'preparing', { pendingSync: true }), item('i2', 'preparing')])
        )
      );
    renderStation();
    const marks = screen.getAllByText('čeka oblak');
    expect(marks).toHaveLength(1);
    expect(marks[0]!.closest('[data-status]')).toHaveTextContent('Jelo i1');
    // Quiet: no live region announces it on every bump.
    expect(marks[0]!.closest('[role="status"]')).toBeNull();
  });

  it('marks a ready item still waiting for the cloud too (offline its recall is refused)', () => {
    const ready = { ...item('r1', 'sent', { pendingSync: true }), status: 'ready' as const };
    useKDSStore.getState().setBoard(
      board(
        order('o-a', [item('i2', 'preparing')], {
          readyItems: [{ ...ready, readyAt: '2026-12-22T10:05:00Z' }],
        })
      )
    );
    renderStation();
    const mark = screen.getByText('čeka oblak');
    expect(mark.closest('[data-recallable]')).toHaveTextContent('Jelo r1');
  });
});
