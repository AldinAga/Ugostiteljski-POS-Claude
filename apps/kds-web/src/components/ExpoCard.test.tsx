import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ExpoCard } from './ExpoCard';
import { ExpoOrder, ExpoStation, ExpoStationStatus } from '@/types/kds';

const T0 = new Date('2026-12-08T10:00:00Z').getTime();

function st(status: ExpoStationStatus, over: Partial<ExpoStation> = {}): ExpoStation {
  return {
    stationId: `s-${status}`,
    stationCode: 'CODE',
    stationName: `Stanica ${status}`,
    status,
    ticketCount: 1,
    oldestQueuedAt: new Date(T0).toISOString(),
    readyAt: null,
    ...over,
  };
}

function makeOrder(over: Partial<ExpoOrder> = {}): ExpoOrder {
  return {
    orderId: 'o1',
    orderNumber: 17,
    status: 'sent',
    tableId: 't1',
    tableName: 'Sto 3',
    areaName: 'Bašta',
    stations: [],
    overallState: 'IN_PROGRESS',
    allReady: false,
    oldestQueuedAt: new Date(T0).toISOString(),
    allReadyAt: null,
    ...over,
  };
}

describe('ExpoCard', () => {
  it('shows a Serbian label per station status', () => {
    const statuses: ExpoStationStatus[] = [
      'queued',
      'preparing',
      'partially_ready',
      'ready',
      'completed',
      'cancelled',
    ];
    render(<ExpoCard order={makeOrder({ stations: statuses.map((s) => st(s)) })} now={T0} />);
    const labelOf = (s: ExpoStationStatus) =>
      screen.getByText(`Stanica ${s}`).parentElement!.querySelector('span:last-child')!.textContent;
    expect(labelOf('queued')).toBe('Čeka');
    expect(labelOf('preparing')).toBe('U pripremi');
    expect(labelOf('partially_ready')).toBe('Delimično spremno');
    expect(labelOf('ready')).toBe('Spremno');
    expect(labelOf('completed')).toBe('Spremno');
    expect(labelOf('cancelled')).toBe('Otkazano');
  });

  it('marks only ready/completed chips as ready', () => {
    render(<ExpoCard order={makeOrder({ stations: [st('queued'), st('ready')] })} now={T0} />);
    expect(screen.getByText('Stanica queued').closest('li')).toHaveAttribute('data-ready', 'false');
    expect(screen.getByText('Stanica ready').closest('li')).toHaveAttribute('data-ready', 'true');
  });

  it('falls back to station code, then a dash, for the chip name', () => {
    render(
      <ExpoCard
        order={makeOrder({
          stations: [
            st('queued', { stationId: 'a', stationName: null, stationCode: 'GRILL' }),
            st('queued', { stationId: 'b', stationName: null, stationCode: null }),
          ],
        })}
        now={T0}
      />
    );
    expect(screen.getByText('GRILL')).toBeInTheDocument();
    expect(screen.getByText('—')).toBeInTheDocument();
  });

  it('shows SVE SPREMNO and data-all-ready only when all ready', () => {
    const { container, rerender } = render(<ExpoCard order={makeOrder()} now={T0} />);
    expect(screen.queryByText('SVE SPREMNO')).toBeNull();
    expect(container.querySelector('[data-all-ready]')).toBeNull();
    rerender(<ExpoCard order={makeOrder({ allReady: true })} now={T0} />);
    expect(screen.getByText('SVE SPREMNO')).toBeInTheDocument();
    expect(container.querySelector('[data-all-ready="true"]')).not.toBeNull();
  });

  it('uses the order number without a table, and shows area and elapsed time', () => {
    render(<ExpoCard order={makeOrder({ tableName: null, areaName: null })} now={T0 + 125_000} />);
    expect(screen.getByText('Narudžba #17')).toBeInTheDocument();
    expect(screen.queryByText('Bašta')).toBeNull();
    expect(screen.getByText('02:05')).toBeInTheDocument();
  });

  it('shows --:-- for an invalid timestamp and 00:00 for a future one', () => {
    const { rerender } = render(
      <ExpoCard order={makeOrder({ oldestQueuedAt: 'not-a-date' })} now={T0} />
    );
    expect(screen.getByText('--:--')).toBeInTheDocument();
    expect(screen.queryByText(/NaN/)).toBeNull();
    rerender(
      <ExpoCard
        order={makeOrder({ oldestQueuedAt: new Date(T0 + 60_000).toISOString() })}
        now={T0}
      />
    );
    expect(screen.getByText('00:00')).toBeInTheDocument();
  });

  it('shows table name and area when present', () => {
    render(<ExpoCard order={makeOrder()} now={T0} />);
    expect(screen.getByText('Sto 3')).toBeInTheDocument();
    expect(screen.getByText('Bašta')).toBeInTheDocument();
  });
});
