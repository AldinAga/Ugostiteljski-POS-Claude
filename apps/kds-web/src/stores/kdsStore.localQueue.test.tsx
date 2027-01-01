import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { AxiosError } from 'axios';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import {
  BUMP_FAILED_MESSAGE,
  BUMP_UNKNOWN_NOTICE_MS,
  QUEUED_BUMP_HOLD_MS,
  RECALL_FAILED_MESSAGE,
  RECALL_NOT_APPLICABLE_MESSAGE,
  RECALL_NOTICE_MS,
  RECALL_UNKNOWN_MESSAGE,
  useKDSStore,
} from '@/stores/kdsStore';
import { clearBoardCaches } from '@/utils/clearBoardCaches';
import { useAuthStore } from '@/stores/authStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { boardApi } from '@/api/endpoints';
import type { BoardItem, BoardOrder, BoardResponse, BumpResponse, ItemStatus } from '@/types/kds';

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
    unavailableOrderIds: new Set(),
    bumpingIds: [],
    pendingBumps: {},
    queuedBumps: {},
    lastUpdatedAt: null,
    licenceLocked: null,
    licenceRecheckSeq: 0,
    licenceLockSeq: 0,
    boardRefreshSeq: 0,
    bumpOutcomeUnknownAt: null,
    recallFailedNotice: null,
    error: null,
    readFailed: false,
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

  it('202: before, at and after the answer the tap stands, with no rollback', async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    let answer!: (v: BumpResponse) => void;
    bump.mockReturnValue(new Promise<BumpResponse>((resolve) => (answer = resolve)));
    const pending = useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');

    // In flight: optimistic status, one pending entry, nothing queued yet.
    let st = useKDSStore.getState();
    expect(statusOf('i1')).toBe('preparing');
    expect(st.bumpingIds).toEqual(['i1']);
    expect(st.pendingBumps).toEqual({ i1: { to: 'preparing', from: 'sent' } });
    expect(st.queuedBumps).toEqual({});

    answer(queued);
    await pending;
    st = useKDSStore.getState();
    expect(statusOf('i1')).toBe('preparing');
    expect(st.bumpingIds).toEqual([]);
    expect(st.pendingBumps).toEqual({});
    expect(st.queuedBumps).toEqual({ i1: { to: 'preparing', at: expect.any(Number) } });

    // Two older snapshots in a row: the queued status holds through both.
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    expect(statusOf('i1')).toBe('preparing');
    expect(Object.keys(useKDSStore.getState().queuedBumps)).toEqual(['i1']);
  });

  it('202: a held status says it waits for the cloud, it is not shown as confirmed', async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockResolvedValue(queued);
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    renderStation();

    act(() => useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')]))));
    const row = screen.getByText('Jelo i1').closest('[data-status]');
    expect(row).toHaveAttribute('data-status', 'preparing');
    expect(row).toHaveTextContent('čeka oblak');
  });

  it("202: the gateway's own unconfirmed status does not release the hold", async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockResolvedValue(queued);
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');

    // The gateway's board: its local status, still waiting for the cloud.
    useKDSStore
      .getState()
      .setBoard(board(order('o1', [item('i1', 'preparing', { pendingSync: true })])));
    expect(Object.keys(useKDSStore.getState().queuedBumps)).toEqual(['i1']);
    // Then the cloud's older snapshot (proxy WS): the item must not jump back.
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    expect(statusOf('i1')).toBe('preparing');
  });

  it('202: a board with pendingSync and an older status does not undo the tap', async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockResolvedValue(queued);
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');

    useKDSStore
      .getState()
      .setBoard(board(order('o1', [item('i1', 'sent', { pendingSync: true })])));
    expect(statusOf('i1')).toBe('preparing');
  });

  it('202 then the cloud refuses (syncFailed): the hold goes, the board and its mark show', async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockResolvedValue(queued);
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    renderStation();

    act(() =>
      useKDSStore
        .getState()
        .setBoard(
          board(
            order('o1', [
              item('i1', 'sent', { syncFailed: true, syncFailedReason: 'item_cancelled' }),
            ])
          )
        )
    );
    expect(useKDSStore.getState().queuedBumps).toEqual({});
    const row = screen.getByText('Jelo i1').closest('[data-status]');
    expect(row).toHaveAttribute('data-status', 'sent');
    expect(row).toHaveTextContent('Oblak je odbio: stavka je otkazana');
    expect(row).not.toHaveTextContent('čeka oblak');
  });

  it('202 to ready, then a recall on this screen: the recalled status shows, not the old hold', async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'preparing')])));
    bump.mockResolvedValue({ ...queued, status: 'ready' });
    await useKDSStore.getState().bumpItem('o1', 'i1', 'ready');

    const ready = { ...item('i1', 'preparing', { pendingSync: true }), status: 'ready' as const };
    useKDSStore
      .getState()
      .setBoard(board(order('o1', [], { readyItems: [{ ...ready, readyAt: null }] })));
    vi.mocked(boardApi.recall).mockResolvedValue(undefined as never);
    await useKDSStore.getState().recallItem('o1', 'i1');

    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'preparing')])));
    expect(statusOf('i1')).toBe('preparing');
    expect(useKDSStore.getState().queuedBumps).toEqual({});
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
    useKDSStore.setState({ licenceLocked: 'expired', licenceRecheckSeq: 0 } as never);
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockResolvedValue(queued);

    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
    // Not even a status re-read: that is how a cloud-accepted bump answers (and a soft lock still queues).
    expect(useKDSStore.getState().licenceRecheckSeq).toBe(0);
    expect(useKDSStore.getState().queuedBumps.i1?.to).toBe('preparing');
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
    ['409', { response: { status: 409, data: { code: 'KDS_TRANSITION_NOT_ALLOWED' } } }],
    // 423 is a licence block now (empties the board): see hooks/licenceLock.test.tsx.
    ['500', { response: { status: 500, data: { code: 'KDS_LOCAL_WRITE_FAILED' } } }],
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

  it.each(['blocked', 'none'] as const)(
    'a hard lock (%s) drops queued bumps, so a lifted lock does not bring an old status back',
    async (lock) => {
      useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
      bump.mockResolvedValue(queued);
      await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');

      useKDSStore.getState().lockLicence(lock);
      expect(useKDSStore.getState().queuedBumps).toEqual({});

      useKDSStore.getState().setLicenceLocked(null);
      useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
      expect(statusOf('i1')).toBe('sent');
    }
  );

  it('a real expiry keeps queued bumps (the kitchen keeps working)', async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockResolvedValue(queued);
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    useKDSStore.getState().lockLicence('expired');
    expect(Object.keys(useKDSStore.getState().queuedBumps)).toEqual(['i1']);
  });

  it('a 202 that lands after a hard lock does not queue anything', async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    let answer!: (v: BumpResponse) => void;
    bump.mockReturnValue(new Promise<BumpResponse>((resolve) => (answer = resolve)));
    const pending = useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    useKDSStore.getState().lockLicence('blocked');
    answer(queued);
    await pending;
    expect(useKDSStore.getState().queuedBumps).toEqual({});
  });

  it('clearBoardCaches (sign-out, unpair, rejection) drops queued bumps too', async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockResolvedValue(queued);
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    clearBoardCaches();
    expect(useKDSStore.getState().queuedBumps).toEqual({});
  });
});

describe('an order the server says is no longer actionable', () => {
  it.each([
    [
      'closed',
      { status: 400, data: { message: 'Narudžba je closed - nije moguće bump-ovati stavke' } },
      'Narudžba #O1 je zatvorena.',
    ],
    [
      'cancelled',
      { status: 409, data: { code: 'KDS_ORDER_CANCELLED' } },
      'Narudžba #O1 je otkazana.',
    ],
  ])(
    'explains why the %s order was removed, even if the board still lists it',
    async (_, response, notice) => {
      const staleBoard = board(
        order('o1', [item('i1', 'sent'), item('i2', 'preparing')]),
        order('o2', [item('i3', 'sent')])
      );
      useKDSStore.getState().setBoard(staleBoard);
      useKDSStore.setState({ bumpOutcomeUnknownAt: Date.now() });
      bump.mockRejectedValueOnce({ response });
      renderStation();

      await act(async () => screen.getByRole('button', { name: 'Start stavku Jelo i1' }).click());
      expect(screen.getByText(notice)).toBeInTheDocument();
      expect(screen.queryByText('Ishod nije poznat, osvežavamo')).not.toBeInTheDocument();
      expect(screen.queryByText(BUMP_FAILED_MESSAGE)).not.toBeInTheDocument();
      expect(screen.queryByText('#O1')).not.toBeInTheDocument();

      act(() => useKDSStore.getState().setBoard(staleBoard));
      expect(screen.queryByRole('button', { name: /stavku Jelo i[12]/ })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Start stavku Jelo i3' })).toBeEnabled();
    }
  );

  it('restores other tickets after an offline restart without reviving the closed ticket', async () => {
    useAuthStore.setState({ user: { tenantId: 'closed-order-test' } as never });
    const now = vi.spyOn(Date, 'now').mockReturnValue(5_000_000);
    useKDSStore
      .getState()
      .setBoard(board(order('o1', [item('i1', 'sent')]), order('o2', [item('i2', 'sent')])));
    now.mockReturnValue(5_001_000);
    bump.mockRejectedValueOnce({ response: { status: 409, data: { code: 'KDS_ORDER_CLOSED' } } });

    try {
      await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
      // There was no successful reread. Simulate a browser restart and an offline cache restore.
      useKDSStore.setState({ orders: [], unavailableOrderIds: new Set(), lastUpdatedAt: null });
      useKDSStore.getState().restoreCachedBoard();

      expect(useKDSStore.getState().orders.map((o) => o.orderId)).toEqual(['o2']);
      expect(useKDSStore.getState().cachedAt).toBe(5_000_000);
    } finally {
      clearBoardCaches();
      useAuthStore.setState({ user: null });
    }
  });
});

describe('504 KDS_BUMP_RESULT_UNKNOWN (sent, no answer from the cloud)', () => {
  const unknown = {
    response: {
      status: 504,
      data: { statusCode: 504, code: 'KDS_BUMP_RESULT_UNKNOWN', refreshBoard: true },
    },
  };

  it('asks for one board refresh, leaves the item to it, and raises no outage or lock', async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockRejectedValue(unknown);

    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    const st = useKDSStore.getState();
    expect(st.boardRefreshSeq).toBe(1);
    expect(st.bumpOutcomeUnknownAt).not.toBeNull();
    expect(st.bumpingIds).toEqual([]);
    expect(st.pendingBumps).toEqual({});
    expect(st.queuedBumps).toEqual({});
    expect(st.error).toBeNull();
    expect(st.readFailed).toBe(false);
    expect(st.licenceLocked).toBeNull();
    expect(statusOf('i1')).toBe('sent');
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'preparing')])));
    expect(statusOf('i1')).toBe('preparing');
  });

  it('shows a short polite notice, then lets it go', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(5_000_000);
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'sent')])));
    bump.mockRejectedValue(unknown);
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');

    const { unmount } = renderStation();
    const notice = screen.getByText('Ishod nije poznat, osvežavamo');
    expect(notice.closest('[aria-live="polite"]')).not.toBeNull();
    expect(notice.closest('[role="alert"]')).toBeNull();
    unmount();

    now.mockReturnValue(5_000_000 + BUMP_UNKNOWN_NOTICE_MS);
    renderStation();
    expect(screen.queryByText('Ishod nije poznat, osvežavamo')).not.toBeInTheDocument();
  });
});

it.each(['success', 'refusal', 'lost response', 'gateway timeout'])(
  'whileInProgress ignores another tap and releases the button after %s',
  async (outcome) => {
    const finishing = outcome === 'gateway timeout';
    useKDSStore
      .getState()
      .setBoard(board(order('o1', [item('i1', finishing ? 'preparing' : 'sent')])));
    let resolve!: (result: BumpResponse | undefined) => void;
    let reject!: (error: unknown) => void;
    bump.mockReturnValueOnce(
      new Promise((yes, no) => {
        resolve = yes;
        reject = no;
      })
    );
    renderStation();

    const button = screen.getByRole('button', {
      name: `${finishing ? 'Gotovo' : 'Start'} stavku Jelo i1`,
    });
    act(() => {
      button.click();
      // A different transition bypasses the same-status check on the optimistic item.
      void useKDSStore.getState().bumpItem('o1', 'i1', finishing ? 'preparing' : 'ready');
    });
    expect(bump).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
    expect(screen.queryByText(BUMP_FAILED_MESSAGE)).not.toBeInTheDocument();

    await act(async () => {
      if (outcome === 'success') resolve(undefined);
      else if (outcome === 'refusal') reject({ response: { status: 400 } });
      else if (finishing) reject({ response: { status: 504 } });
      else reject(new AxiosError('timeout', 'ECONNABORTED'));
    });
    expect(
      screen.getByRole('button', {
        name: `${outcome === 'success' || finishing ? 'Gotovo' : 'Start'} stavku Jelo i1`,
      })
    ).toBeEnabled();
    expect(screen.queryByText(BUMP_FAILED_MESSAGE) !== null).toBe(outcome === 'refusal');
  }
);

describe('recall 409 KDS_RECALL_NEEDS_CLOUD (the gateway will not undo a ready item offline)', () => {
  const needsCloud = {
    response: { status: 409, data: { statusCode: 409, code: 'KDS_RECALL_NEEDS_CLOUD' } },
  };
  const NOTICE = 'Vraćanje stavke radi kad se veza vrati.';
  const recall = vi.mocked(boardApi.recall);

  beforeEach(() => {
    recall.mockReset();
    useKDSStore.setState({ recallNeedsCloudAt: null } as never);
  });

  it('keeps the item as it is and says so, with no outage, error or lock', async () => {
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'preparing')])));
    recall.mockRejectedValue(needsCloud);

    await useKDSStore.getState().recallItem('o1', 'i1');
    const st = useKDSStore.getState();
    expect(st.recallNeedsCloudAt).not.toBeNull();
    expect(st.bumpingIds).toEqual([]);
    expect(st.error).toBeNull();
    expect(st.readFailed).toBe(false);
    expect(st.licenceLocked).toBeNull();
  });

  it('any other recall failure raises no such notice', async () => {
    recall.mockRejectedValue({ response: { status: 409, data: { code: 'SOMETHING_ELSE' } } });
    await useKDSStore.getState().recallItem('o1', 'i1');
    expect(useKDSStore.getState().recallNeedsCloudAt).toBeNull();
  });

  it('a successful recall clears an old notice', async () => {
    useKDSStore.setState({ recallNeedsCloudAt: 1 } as never);
    recall.mockResolvedValue({});
    await useKDSStore.getState().recallItem('o1', 'i1');
    expect(useKDSStore.getState().recallNeedsCloudAt).toBeNull();
  });

  it('shows the Serbian notice politely, then lets it go', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(7_000_000);
    useKDSStore.getState().setBoard(board(order('o1', [item('i1', 'preparing')])));
    recall.mockRejectedValue(needsCloud);
    await useKDSStore.getState().recallItem('o1', 'i1');

    const { unmount } = renderStation();
    const notice = screen.getByText(NOTICE);
    expect(notice.closest('[aria-live="polite"]')).not.toBeNull();
    unmount();

    now.mockReturnValue(7_000_000 + RECALL_NOTICE_MS);
    renderStation();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });
});

describe('bump that fails otherwise: the button flips back AND the cook is told', () => {
  beforeEach(() => {
    useKDSStore.setState({
      recallFailedNotice: null,
      orders: [order('o1', [item('i1', 'sent')])],
    } as never);
  });

  it('a refusal that is not a lock rolls the item back and shows a notice', async () => {
    bump.mockRejectedValue({ response: { status: 500, data: {} } });
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    expect(statusOf('i1')).toBe('sent');
    expect(useKDSStore.getState().recallFailedNotice?.text).toBe(BUMP_FAILED_MESSAGE);
    expect(useKDSStore.getState().bumpingIds).toEqual([]);
  });

  it('a licence lock shows the lock, not this notice', async () => {
    bump.mockRejectedValue({ response: { status: 402, data: { code: 'KDS_LICENCE_LOCKED' } } });
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    expect(useKDSStore.getState().recallFailedNotice).toBeNull();
  });
});

describe('recall that fails otherwise (T-025): the cook is told, never left guessing', () => {
  const recall = vi.mocked(boardApi.recall);

  beforeEach(() => {
    recall.mockReset();
    useKDSStore.setState({
      recallFailedNotice: null,
      recallNeedsCloudAt: null,
      boardRefreshSeq: 0,
    } as never);
  });

  it('504 KDS_RECALL_RESULT_UNKNOWN: says the result is unknown and asks for one board read', async () => {
    recall.mockRejectedValue({
      response: { status: 504, data: { code: 'KDS_RECALL_RESULT_UNKNOWN' } },
    });
    await useKDSStore.getState().recallItem('o1', 'i1');
    const st = useKDSStore.getState();
    expect(st.recallFailedNotice?.text).toBe(RECALL_UNKNOWN_MESSAGE);
    expect(st.boardRefreshSeq).toBe(1);
    expect(st.licenceLocked).toBeNull();
    expect(st.bumpingIds).toEqual([]);
  });

  it('another 409 (the cloud says no): a plain failure notice', async () => {
    recall.mockRejectedValue({ response: { status: 409, data: { code: 'SOMETHING_ELSE' } } });
    await useKDSStore.getState().recallItem('o1', 'i1');
    expect(useKDSStore.getState().recallFailedNotice?.text).toBe(RECALL_FAILED_MESSAGE);
    expect(useKDSStore.getState().recallNeedsCloudAt).toBeNull();
  });

  it('409 KDS_RECALL_NOT_APPLICABLE: says the cloud never confirmed the item', async () => {
    recall.mockRejectedValue({
      response: { status: 409, data: { code: 'KDS_RECALL_NOT_APPLICABLE' } },
    });
    await useKDSStore.getState().recallItem('o1', 'i1');
    expect(useKDSStore.getState().recallFailedNotice?.text).toBe(RECALL_NOT_APPLICABLE_MESSAGE);
    expect(useKDSStore.getState().recallNeedsCloudAt).toBeNull();
  });

  it('no answer at all: shows uncertainty and requests a fresh board', async () => {
    recall.mockRejectedValue(new AxiosError('Network Error', 'ERR_NETWORK'));
    await useKDSStore.getState().recallItem('o1', 'i1');
    expect(useKDSStore.getState().recallFailedNotice?.text).toBe(RECALL_UNKNOWN_MESSAGE);
    expect(useKDSStore.getState().boardRefreshSeq).toBe(1);
    expect(useKDSStore.getState().bumpingIds).toEqual([]);
  });

  it('a licence lock shows the lock, not this notice', async () => {
    recall.mockRejectedValue({ response: { status: 402, data: { code: 'KDS_LICENCE_LOCKED' } } });
    await useKDSStore.getState().recallItem('o1', 'i1');
    expect(useKDSStore.getState().recallFailedNotice).toBeNull();
  });

  it('a successful recall clears an old notice; the notice is read politely and lets go', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(9_000_000);
    recall.mockRejectedValue({ response: { status: 400 } });
    await useKDSStore.getState().recallItem('o1', 'i1');

    const { unmount } = renderStation();
    expect(screen.getByText(RECALL_FAILED_MESSAGE).closest('[aria-live="polite"]')).not.toBeNull();
    unmount();
    now.mockReturnValue(9_000_000 + RECALL_NOTICE_MS);
    const second = renderStation();
    expect(screen.queryByText(RECALL_FAILED_MESSAGE)).not.toBeInTheDocument();
    second.unmount();

    recall.mockResolvedValue({});
    await useKDSStore.getState().recallItem('o1', 'i1');
    expect(useKDSStore.getState().recallFailedNotice).toBeNull();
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

  describe('posle povratka veze (vežba ispada, T-019 i T-023)', () => {
    const announced = () => {
      const seen: string[][] = [];
      const on = (e: Event) =>
        seen.push(
          (e as CustomEvent<{ incoming: BoardOrder[] }>).detail.incoming.map((o) => o.orderId)
        );
      window.addEventListener('kds:board-changed', on);
      return { seen, stop: () => window.removeEventListener('kds:board-changed', on) };
    };

    it('an order already shown as L-3 is not announced again under its cloud number', () => {
      const local = order('local-3', [item('i1', 'sent'), item('i2', 'sent')], {
        orderNumber: 'L-3',
        orderNumberPending: true,
        localOnly: true,
      });
      useKDSStore.getState().setBoard(board(local));
      const { seen, stop } = announced();

      // The cloud's board: same items, the order now has its own id and number.
      useKDSStore
        .getState()
        .setBoard(
          board(order('cloud-4', [item('i1', 'sent'), item('i2', 'sent')], { orderNumber: '4' }))
        );
      stop();
      expect(seen.flat()).not.toContain('cloud-4');
    });

    it('a genuinely new order (new items) is still announced', () => {
      useKDSStore.getState().setBoard(board(order('o-a', [item('i1', 'sent')])));
      const { seen, stop } = announced();
      useKDSStore
        .getState()
        .setBoard(board(order('o-a', [item('i1', 'sent')]), order('o-b', [item('i9', 'sent')])));
      stop();
      expect(seen.flat()).toEqual(['o-b']);
    });

    it('a held cancelled item loses "čeka oblak" and the L- number', () => {
      const held = {
        ...item('i1', 'sent', {
          offBoard: true,
          syncFailed: true,
          syncFailedReason: 'item_cancelled',
        }),
        status: 'cancelled' as const,
      };
      useKDSStore
        .getState()
        .setBoard(
          board(
            order('o-a', [held], { orderNumber: 'L-2', orderNumberPending: true, localOnly: true })
          )
        );
      renderStation();
      expect(screen.getByText('Jelo i1')).toBeInTheDocument();
      expect(screen.queryByText(/čeka oblak/)).not.toBeInTheDocument();
      expect(screen.queryByText(/L-2/)).not.toBeInTheDocument();
    });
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

describe('stavka bez stanice (unrouted)', () => {
  it('says so in text on the row, and only on that row', () => {
    useKDSStore
      .getState()
      .setBoard(
        board(
          order('o-a', [
            item('i1', 'sent', { kitchenStation: null, unrouted: true }),
            item('i2', 'sent'),
          ])
        )
      );
    renderStation();
    const marks = screen.getAllByText('Bez stanice');
    expect(marks).toHaveLength(1);
    expect(marks[0]!.closest('[data-status]')).toHaveTextContent('Jelo i1');
  });

  it('a ready unrouted item says so too', () => {
    const ready = { ...item('r1', 'sent', { kitchenStation: null, unrouted: true }) };
    useKDSStore.getState().setBoard(
      board(
        order('o-a', [item('i2', 'preparing')], {
          readyItems: [{ ...ready, status: 'ready', readyAt: null }],
        })
      )
    );
    renderStation();
    expect(screen.getByText('Bez stanice').closest('[data-recallable]')).toHaveTextContent(
      'Jelo r1'
    );
  });

  it('bumps like any other item', async () => {
    useKDSStore
      .getState()
      .setBoard(
        board(order('o-a', [item('i1', 'sent', { kitchenStation: null, unrouted: true })]))
      );
    bump.mockResolvedValue(undefined);
    renderStation();
    await act(async () => screen.getByRole('button', { name: 'Start stavku Jelo i1' }).click());
    expect(bump).toHaveBeenCalledWith('i1', { orderId: 'o-a', toStatus: 'preparing' });
    expect(statusOf('i1')).toBe('preparing');
  });

  it('a cloud item (no unrouted field) has no mark', () => {
    useKDSStore.getState().setBoard(board(order('o-a', [item('i1', 'sent')])));
    renderStation();
    expect(screen.queryByText('Bez stanice')).not.toBeInTheDocument();
  });
});

describe('oblak je odbio bump (syncFailed)', () => {
  const failed = (reason: string | null) => ({ syncFailed: true, syncFailedReason: reason });

  it.each([
    ['Cloud sync endpoint returned 409: item_cancelled', 'stavka je otkazana'],
    ['rejected: order_not_found', 'oblak ne zna za narudžbu'],
    ['not_found', 'oblak ne zna za narudžbu'],
    [
      'Quarantine: Unknown status from the cloud after 5 answers: {"x":1}',
      'nejasan odgovor oblaka',
    ],
    ['something else entirely', 'razlog nije poznat'],
    [null, 'razlog nije poznat'],
  ])('reason %s reads as "%s", never the raw text', (reason, text) => {
    useKDSStore.getState().setBoard(board(order('o-a', [item('i1', 'preparing', failed(reason))])));
    renderStation();
    const mark = screen.getByText(`Oblak je odbio: ${text}`);
    expect(mark.closest('[data-status]')).toHaveTextContent('Jelo i1');
    if (reason) expect(screen.queryByText(new RegExp(reason.slice(0, 12)))).not.toBeInTheDocument();
    // Noticeable, not an alarm.
    expect(mark.closest('[role="alert"]')).toBeNull();
  });

  it('a ready item the cloud refused is not shown as done', () => {
    const ready = item('r1', 'sent', failed('item_cancelled'));
    useKDSStore.getState().setBoard(
      board(
        order('o-a', [item('i2', 'preparing')], {
          readyItems: [{ ...ready, status: 'ready', readyAt: null }],
        })
      )
    );
    renderStation();
    const row = screen.getByText('Oblak je odbio: stavka je otkazana').closest('[data-recallable]');
    expect(row).toHaveTextContent('Jelo r1');
    expect(row).toHaveAttribute('data-sync-failed', 'true');
    // Amber, not the green ready-lane styling.
    expect(row!.className).toMatch(/item_sync_failed/);
    expect(row!.className).not.toMatch(/item_ready_lane/);
  });

  it('a waiting mark and a failure are never shown together; no field, no mark', () => {
    useKDSStore.getState().setBoard(
      board(
        order('o-a', [
          // Not a shape the gateway sends, but if it did the failure wins.
          item('i1', 'preparing', { ...failed('x'), pendingSync: true }),
          item('i2', 'preparing', { syncFailed: false, syncFailedReason: null }),
          item('i3', 'preparing'),
        ])
      )
    );
    renderStation();
    expect(screen.getAllByText(/Oblak je odbio/)).toHaveLength(1);
    expect(screen.queryByText('čeka oblak')).not.toBeInTheDocument();
  });
});
