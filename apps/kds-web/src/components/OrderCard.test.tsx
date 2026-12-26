import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { OrderCard } from './OrderCard';
import { useKDSStore } from '@/stores/kdsStore';
import { boardApi } from '@/api/endpoints';
import { BoardOrder } from '@/types/kds';

vi.mock('@/api/endpoints', () => ({
  boardApi: {
    bump: vi.fn().mockResolvedValue(undefined),
    recall: vi.fn().mockResolvedValue(undefined),
  },
}));

function makeOrder(overrides: Partial<BoardOrder> = {}): BoardOrder {
  return {
    orderId: 'order-1',
    orderNumber: '42',
    status: 'sent',
    type: 'dine_in',
    guestCount: 2,
    tableId: 'table-1',
    tableName: 'Sto 3',
    areaName: 'Sala',
    note: null,
    openedAt: new Date().toISOString(),
    elapsedSeconds: 30,
    slaState: 'ok',
    items: [],
    readyItems: [],
    ...overrides,
  };
}

function makeActiveItem(overrides: Partial<BoardOrder['items'][number]> = {}) {
  return {
    id: 'item-1',
    productName: 'Pica Margarita',
    variantName: null,
    quantity: 1,
    status: 'sent' as const,
    kitchenStation: 'Kitchen',
    note: null,
    seatNumber: null,
    course: 1,
    displayOrder: 1,
    sentAt: new Date().toISOString(),
    elapsedSeconds: 30,
    slaState: 'ok' as const,
    modifiers: [],
    ...overrides,
  };
}

function makeReadyItem(overrides: Partial<BoardOrder['readyItems'][number]> = {}) {
  return {
    id: 'item-2',
    productName: 'Pasta',
    variantName: null,
    quantity: 1,
    status: 'ready' as const,
    kitchenStation: 'Kitchen',
    note: null,
    seatNumber: null,
    course: 1,
    displayOrder: 2,
    sentAt: new Date().toISOString(),
    readyAt: new Date().toISOString(),
    elapsedSeconds: 10,
    slaState: 'ok' as const,
    modifiers: [],
    ...overrides,
  };
}

describe('order number on the card', () => {
  it('shows #61 when the board sends the number as a number', () => {
    render(<OrderCard order={makeOrder({ orderNumber: 61 })} />);
    expect(screen.getByText('#61')).toBeInTheDocument();
  });

  it('shows #61 when the board sends the number as a string', () => {
    render(<OrderCard order={makeOrder({ orderNumber: '61' })} />);
    expect(screen.getByText('#61')).toBeInTheDocument();
  });
});

describe('table on the card', () => {
  it('shows the table name the board sends', () => {
    render(<OrderCard order={makeOrder({ tableName: 'Sto 4', guestCount: 12 })} />);
    expect(screen.getByText('Sto 4')).toBeInTheDocument();
  });

  it('without a table name invents no table from the guest count', () => {
    const { container } = render(
      <OrderCard order={makeOrder({ tableName: null, guestCount: 12 })} />
    );
    expect(container).not.toHaveTextContent(/Sto\b/);
    expect(container).not.toHaveTextContent('12');
  });
});

describe('OrderCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useKDSStore.setState({ bumpingIds: [] });
  });

  it('prikazuje aktivne stavke sa bump dugmetom, bez recall lane-a kad nema ready stavki', () => {
    const order = makeOrder({ items: [makeActiveItem()] });
    render(<OrderCard order={order} />);

    expect(screen.getByText('Pica Margarita')).toBeInTheDocument();
    expect(screen.queryByText(/Gotovo — dostupno za recall/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Recall stavku/)).not.toBeInTheDocument();
  });

  it("prikazuje odvojenu 'recall lane' sekciju za ready stavke, sa Recall dugmetom", () => {
    const order = makeOrder({ items: [makeActiveItem()], readyItems: [makeReadyItem()] });
    render(<OrderCard order={order} />);

    expect(screen.getByText(/Gotovo — dostupno za recall/)).toBeInTheDocument();
    expect(screen.getByText('Pasta')).toBeInTheDocument();
    expect(screen.getByLabelText('Recall stavku Pasta')).toBeInTheDocument();
  });

  it('klik na Recall poziva boardApi.recall sa orderId/itemId ready stavke', async () => {
    const order = makeOrder({ readyItems: [makeReadyItem({ id: 'item-2' })] });
    render(<OrderCard order={order} />);

    fireEvent.click(screen.getByLabelText('Recall stavku Pasta'));

    await vi.waitFor(() => {
      expect(boardApi.recall).toHaveBeenCalledWith('item-2', {
        orderId: 'order-1',
        reason: undefined,
      });
    });
  });

  it('disable-uje Recall dugme dok je recall u toku (bumpingIds)', () => {
    useKDSStore.setState({ bumpingIds: ['item-2'] });
    const order = makeOrder({ readyItems: [makeReadyItem({ id: 'item-2' })] });
    render(<OrderCard order={order} />);

    const button = screen.getByLabelText('Recall stavku Pasta');
    expect(button).toBeDisabled();
  });

  it('kartica dobija klasu card_preparing kad je bar jedna stavka u pripremi', () => {
    const order = makeOrder({
      items: [
        makeActiveItem({ id: 'item-1', status: 'sent' }),
        makeActiveItem({ id: 'item-3', status: 'preparing' }),
      ],
    });
    render(<OrderCard order={order} />);

    expect(screen.getByRole('article').className).toMatch(/card_preparing/);
  });

  it('kartica nema klasu card_preparing kad su sve stavke nove', () => {
    const order = makeOrder({
      items: [
        makeActiveItem({ id: 'item-1', status: 'sent' }),
        makeActiveItem({ id: 'item-3', status: 'sent' }),
      ],
    });
    render(<OrderCard order={order} />);

    expect(screen.getByRole('article').className).not.toMatch(/card_preparing/);
  });

  it('otkazana stavka (cancelled) je uklonjena sa board-a od strane servera — OrderCard ne renderuje ništa za nju (ni items ni readyItems je sadrže)', () => {
    // Server (getBoard) nikad ne šalje cancelled stavke u items/readyItems —
    // ista logika kao za 'ready' pre recall slice-a (§8: "drops off the
    // board"). OrderCard sam po sebi nema šta posebno da radi za cancelled
    // stavke: one jednostavno nisu u nizu koji dobija. Ovaj test dokumentuje
    // tu odluku (vidi i order-kds-delta.e2e-spec.ts na cloud-api strani za
    // stvarnu server-side proveru).
    const order = makeOrder({ items: [makeActiveItem({ id: 'item-1' })], readyItems: [] });
    render(<OrderCard order={order} />);

    expect(screen.getAllByRole('button')).toHaveLength(1); // samo bump dugme za item-1
  });

  it('gives each bump button the product name, so identical buttons can be told apart', () => {
    const order = makeOrder({
      items: [
        makeActiveItem({ id: 'a', productName: 'Pica' }),
        makeActiveItem({ id: 'b', productName: 'Salata' }),
      ],
    });
    render(<OrderCard order={order} />);
    expect(screen.getByRole('button', { name: 'Start stavku Pica' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start stavku Salata' })).toBeInTheDocument();
  });
});
