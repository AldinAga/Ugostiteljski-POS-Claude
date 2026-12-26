import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { OrderCard, syncFailedText } from './OrderCard';
import { useKDSStore } from '@/stores/kdsStore';
import { boardApi } from '@/api/endpoints';
import { logger } from '@/utils/logger';
import type { BoardItem, BoardOrder } from '@/types/kds';

// site-gateway #442: an item the cloud cancelled while the kitchen's tap was queued is held on the
// board as offBoard (status 'cancelled', syncFailed, a short reason code), never with a live status.
vi.mock('@/api/endpoints', () => ({
  boardApi: { bump: vi.fn(), recall: vi.fn(), get: vi.fn() },
}));

const bump = vi.mocked(boardApi.bump);

function item(extra: Partial<BoardItem> = {}): BoardItem {
  return {
    id: 'i1',
    productName: 'Ćevapi',
    variantName: null,
    quantity: 1,
    status: 'sent',
    kitchenStation: 'K',
    note: null,
    seatNumber: null,
    course: null,
    displayOrder: null,
    sentAt: null,
    elapsedSeconds: 900,
    slaState: 'ok',
    modifiers: [],
    ...extra,
  };
}

const held = (reason: string, extra: Partial<BoardItem> = {}) =>
  item({
    status: 'cancelled',
    offBoard: true,
    syncFailed: true,
    syncFailedReason: reason,
    pendingSync: false,
    revision: 0,
    // The gateway may carry the last known SLA; a held item must not show it.
    slaState: 'critical',
    ...extra,
  });

function order(items: BoardItem[], extra: Partial<BoardOrder> = {}): BoardOrder {
  return {
    orderId: 'o1',
    orderNumber: '7',
    status: 'in_progress',
    type: 'normal',
    guestCount: null,
    tableId: null,
    tableName: 'Sto 1',
    areaName: null,
    note: null,
    openedAt: '2026-12-22T10:00:00Z',
    // 15 min and critical: a live order shows "Dugo čeka" and the SLA colour.
    elapsedSeconds: 900,
    slaState: 'critical',
    items,
    readyItems: [],
    ...extra,
  };
}

const board = (...orders: BoardOrder[]) =>
  ({ station: { id: 'st-1', code: 'K', name: 'Kuhinja' }, orders, source: 'local' }) as never;

beforeEach(() => {
  bump.mockReset();
  vi.restoreAllMocks();
  useKDSStore.setState({
    stationId: 'st-1',
    locationId: 'loc-1',
    orders: [],
    bumpingIds: [],
    pendingBumps: {},
    queuedBumps: {},
    licenceLocked: null,
    licenceLockFromGateway: false,
    lastUpdatedAt: null,
    error: null,
  } as never);
});

describe('held (offBoard) item on the card', () => {
  it('is struck through, says "Stornirano" and has no button at all', () => {
    const { container } = render(
      <OrderCard order={order([held('transition_not_allowed', { note: 'bez luka' })])} />
    );
    // The note tells two of the same dish apart.
    expect(screen.getByText('„bez luka”')).toBeInTheDocument();
    const row = container.querySelector('[data-off-board="true"]');
    expect(row).not.toBeNull();
    expect(row!.querySelector('[data-struck="true"]')).toHaveTextContent('Ćevapi');
    expect(screen.getByText('Stornirano')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText('Done')).toBeNull();
    expect(screen.queryByText('KASNI')).toBeNull();
  });

  it.each([
    ['item_cancelled', 'Stavka je otkazana u oblaku'],
    ['item_cancelled_at_till', 'Stavka je otkazana na kasi'],
    ['transition_not_allowed', 'Stavka je otkazana ili je narudžba zatvorena'],
    ['order_not_found', 'Oblak ne poznaje ovu narudžbu'],
    ['no_kitchen_ticket', 'Oblak nema kuhinjski nalog'],
    ['invalid_payload', 'Oblak nije razumeo promenu'],
    ['unknown', 'Oblak nije prihvatio promenu'],
    ['something the gateway never sends', 'Oblak nije prihvatio promenu'],
  ])('reason %s reads "%s"', (reason, text) => {
    render(<OrderCard order={order([held(reason)])} />);
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByText(/Oblak je odbio/)).toBeNull();
  });

  it('transition_not_allowed on a held item never says the cloud forbids the change', () => {
    expect(syncFailedText('transition_not_allowed', true)).not.toMatch(/ne dozvoljava/);
    // A live item the cloud refused keeps its old text.
    expect(syncFailedText('transition_not_allowed')).toBe('oblak ne dozvoljava ovu promenu');
  });

  it('an order of held items only shows no SLA colour, no KASNI and no "Dugo čeka"', () => {
    const { container } = render(<OrderCard order={order([held('item_cancelled')])} />);
    const card = container.querySelector('article')!;
    expect(card.getAttribute('data-sla')).toBeNull();
    expect(card.className).not.toMatch(/card_sla_critical/);
    expect(screen.queryByText('Dugo čeka')).toBeNull();
  });

  it('control: the same order with one live item keeps its SLA and "Dugo čeka"', () => {
    const { container } = render(
      <OrderCard order={order([held('item_cancelled'), item({ id: 'i2' })])} />
    );
    expect(container.querySelector('article')!.getAttribute('data-sla')).toBe('critical');
    expect(screen.getByText('Dugo čeka')).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });
});

describe('held item in the store', () => {
  it('a bump of a held item sends no request', async () => {
    useKDSStore.getState().setBoard(board(order([held('item_cancelled')])));
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    expect(bump).not.toHaveBeenCalled();
  });

  it('a pending bump does not lay a live status over an item that comes back held', () => {
    useKDSStore.setState({ pendingBumps: { i1: { to: 'preparing', from: 'sent' } } } as never);
    useKDSStore.getState().setBoard(board(order([held('item_cancelled')])));
    expect(useKDSStore.getState().orders[0]!.items[0]!.status).toBe('cancelled');
  });

  it('a new order holding only held items fires no new-order signal; a live one still does', () => {
    const events: { incoming: BoardOrder[] }[] = [];
    const onChange = (e: Event) => events.push((e as CustomEvent).detail);
    window.addEventListener('kds:board-changed', onChange);
    try {
      useKDSStore.getState().setBoard(board());
      useKDSStore
        .getState()
        .setBoard(board(order([held('item_cancelled')], { orderId: 'host', status: 'sent' })));
      expect(events).toHaveLength(0);

      useKDSStore
        .getState()
        .setBoard(
          board(
            order([held('item_cancelled')], { orderId: 'host' }),
            order([item({ id: 'live-1' })], { orderId: 'live' })
          )
        );
      expect(events.map((e) => e.incoming.map((o) => o.orderId))).toEqual([['live']]);
    } finally {
      window.removeEventListener('kds:board-changed', onChange);
    }
  });

  it('409 KDS_ITEM_CANCELLED: the optimistic status goes and the item shows as cancelled, no error', async () => {
    const errorLog = vi.spyOn(logger, 'error');
    useKDSStore.getState().setBoard(board(order([item()])));
    bump.mockRejectedValue({ response: { status: 409, data: { code: 'KDS_ITEM_CANCELLED' } } });

    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');

    const s = useKDSStore.getState();
    expect(s.orders[0]!.items[0]).toMatchObject({
      status: 'cancelled',
      offBoard: true,
      syncFailed: true,
      syncFailedReason: 'item_cancelled',
      pendingSync: false,
    });
    expect(s.bumpingIds).toEqual([]);
    expect(s.pendingBumps).toEqual({});
    expect(s.error).toBeNull();
    expect(s.licenceLocked).toBeNull();
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('control: another 409 still rolls back to the last status', async () => {
    useKDSStore.getState().setBoard(board(order([item()])));
    bump.mockRejectedValue({ response: { status: 409, data: { code: 'KDS_REVISION_CONFLICT' } } });
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    expect(useKDSStore.getState().orders[0]!.items[0]).toMatchObject({ status: 'sent' });
    expect(useKDSStore.getState().orders[0]!.items[0]!.offBoard).toBeUndefined();
  });
});
