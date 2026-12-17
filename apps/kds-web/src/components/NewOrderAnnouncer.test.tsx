import { describe, it, expect } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { NewOrderAnnouncer, announcementFor } from './NewOrderAnnouncer';
import type { BoardOrder } from '@/types/kds';

const o = (orderNumber: string, tableName: string | null) =>
  ({ orderNumber, tableName }) as unknown as BoardOrder;

const fire = (incoming: BoardOrder[]) =>
  act(() => {
    window.dispatchEvent(
      new CustomEvent('kds:board-changed', { detail: { incoming, removedCount: 0 } })
    );
  });

describe('NewOrderAnnouncer', () => {
  it('is a polite live region that is present before anything is announced', () => {
    render(<NewOrderAnnouncer />);
    const region = screen.getByRole('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toBe('');
  });

  it('announces a new order with number and table', () => {
    render(<NewOrderAnnouncer />);
    fire([o('12', 'Sto 4')]);
    expect(screen.getByRole('status').textContent).toBe('Nova porudžbina: #12, Sto 4');
  });

  it('does not announce when only orders were removed', () => {
    render(<NewOrderAnnouncer />);
    fire([]);
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('lists several orders from one sync', () => {
    expect(announcementFor([o('1', null), o('2', 'Sto 2')])).toBe('Nove porudžbine: #1; #2, Sto 2');
  });
});
