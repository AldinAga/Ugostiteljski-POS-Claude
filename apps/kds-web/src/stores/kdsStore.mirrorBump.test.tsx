import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useKDSStore } from '@/stores/kdsStore';
import { boardApi } from '@/api/endpoints';
import { OrderCard } from '@/components/OrderCard';
import type { BoardItem, BoardOrder } from '@/types/kds';

// Gateway in local mode refuses a bump of a mirrored item: 503 KDS_MIRROR_BUMP_UNSUPPORTED.
vi.mock('@/api/endpoints', () => ({
  boardApi: { bump: vi.fn(), recall: vi.fn(), get: vi.fn() },
}));

const bump = vi.mocked(boardApi.bump);
const MSG = 'Stavka iz oblaka se ne može menjati bez veze.';
const FALLBACK = 'Dok nema veze sa oblakom ova stavka se ne može menjati.';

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

const status = () => useKDSStore.getState().orders[0]?.items[0]?.status;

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
    bumpNotice: null,
    error: null,
  } as never);
  useKDSStore.getState().setBoard({
    station: { id: 'st-1', code: 'K', name: 'Kuhinja' },
    orders: [order([item({ mirrored: true })])],
    source: 'local',
  } as never);
});

describe('503 KDS_MIRROR_BUMP_UNSUPPORTED', () => {
  const refuse = (data: object) => ({ response: { status: 503, data } });

  it.each([
    ['message', { code: 'KDS_MIRROR_BUMP_UNSUPPORTED', message: MSG }],
    ['error.message', { error: { code: 'KDS_MIRROR_BUMP_UNSUPPORTED', message: MSG } }],
  ])('rolls back and keeps the gateway message (%s), with no lock', async (_n, data) => {
    bump.mockRejectedValue(refuse(data));
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    const st = useKDSStore.getState();
    expect(status()).toBe('sent');
    expect(st.bumpNotice?.text).toBe(MSG);
    expect(st.licenceLocked).toBeNull();
    expect(st.licenceLockFromGateway).toBe(false);
    expect(st.queuedBumps).toEqual({});
    expect(st.bumpingIds).toEqual([]);
    expect(st.error).toBeNull();
    expect(bump).toHaveBeenCalledTimes(1);
  });

  it('falls back to the default text when the body has no message', async () => {
    bump.mockRejectedValue(refuse({ code: 'KDS_MIRROR_BUMP_UNSUPPORTED' }));
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    expect(useKDSStore.getState().bumpNotice?.text).toBe(FALLBACK);
  });

  it('any other 503 is an ordinary failure: rolled back, no notice', async () => {
    bump.mockRejectedValue(refuse({ code: 'SOMETHING_ELSE', message: MSG }));
    await useKDSStore.getState().bumpItem('o1', 'i1', 'preparing');
    expect(status()).toBe('sent');
    expect(useKDSStore.getState().bumpNotice).toBeNull();
  });
});

describe('bump button of a mirrored item', () => {
  const button = () => screen.getByRole('button');

  it('is disabled for mirrored + local source, with an explanation', () => {
    render(<OrderCard order={useKDSStore.getState().orders[0]!} />);
    expect(button()).toBeDisabled();
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    expect(button()).toHaveAttribute('title', FALLBACK);
    expect(button().getAttribute('aria-label')).toContain(FALLBACK);
  });

  it('stays enabled when the source is the cloud', () => {
    useKDSStore.setState({ boardSource: 'cloud' });
    render(<OrderCard order={useKDSStore.getState().orders[0]!} />);
    expect(button()).toBeEnabled();
    expect(button()).not.toHaveAttribute('aria-disabled');
  });

  it('stays enabled for a local item that is not mirrored', () => {
    render(<OrderCard order={order([item()])} />);
    expect(button()).toBeEnabled();
  });
});
