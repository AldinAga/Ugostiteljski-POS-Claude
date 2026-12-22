import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ExpoReadyAnnouncer } from './ExpoReadyAnnouncer';
import type { ExpoOrder } from '@/types/kds';

const o = (orderId: string, allReady: boolean) =>
  ({ orderId, orderNumber: orderId, tableName: 'Sto 4', allReady }) as unknown as ExpoOrder;

describe('ExpoReadyAnnouncer', () => {
  it('stays silent on first load, even for orders that are already ready', () => {
    render(<ExpoReadyAnnouncer orders={[o('1', true)]} />);
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('announces an order that turns ready, once, not on the next poll', () => {
    const { rerender } = render(<ExpoReadyAnnouncer orders={[o('1', false)]} />);
    rerender(<ExpoReadyAnnouncer orders={[o('1', true)]} />);
    expect(screen.getByRole('status').textContent).toBe('Spremno za izdavanje: #1, Sto 4');
    rerender(<ExpoReadyAnnouncer orders={[o('1', true), o('2', false)]} />);
    expect(screen.getByRole('status').textContent).toBe('Spremno za izdavanje: #1, Sto 4');
  });
});

describe('ExpoReadyAnnouncer before the first poll', () => {
  it('does not treat the empty pre-load list as baseline', () => {
    const { rerender } = render(<ExpoReadyAnnouncer orders={[]} loaded={false} />);
    rerender(<ExpoReadyAnnouncer orders={[o('1', true)]} loaded />);
    expect(screen.getByRole('status').textContent).toBe('');
  });
});
