import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ExpoOrder } from '@/types/kds';

const sync = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('@/hooks/useExpoSync', () => ({ useExpoSync: () => sync.value }));

import { Expo } from './Expo';
import { useSettingsStore } from '@/stores/settingsStore';
import { useKDSStore } from '@/stores/kdsStore';

function order(id: string, over: Partial<ExpoOrder> = {}): ExpoOrder {
  return {
    orderId: id,
    orderNumber: id,
    status: 'sent',
    tableId: id,
    tableName: `Sto ${id}`,
    areaName: null,
    stations: [],
    overallState: 'IN_PROGRESS',
    allReady: false,
    oldestQueuedAt: '2026-12-08T10:00:00Z',
    allReadyAt: null,
    ...over,
  };
}

function setSync(over: Record<string, unknown>) {
  sync.value = { orders: [], error: null, loading: false, lastUpdatedAt: 1, ...over };
}

/** Visible status notices: not the always-mounted licence banner, not the sr-only ready announcer. */
const notices = () =>
  screen
    .queryAllByRole('status')
    .filter((el) => el.dataset.testid !== 'licence-banner' && el.textContent !== '');

function renderExpo() {
  return render(
    <MemoryRouter>
      <Expo />
    </MemoryRouter>
  );
}

beforeEach(() => {
  useSettingsStore.setState({ locationId: 'loc-1', fullscreen: false });
  useKDSStore.setState({ licenceLocked: null });
  setSync({});
});

describe('Expo', () => {
  it('sorts ready orders first, then oldest first', () => {
    setSync({
      orders: [
        order('A', { oldestQueuedAt: '2026-12-08T10:05:00Z' }),
        order('B', { oldestQueuedAt: '2026-12-08T10:01:00Z' }),
        order('C', { oldestQueuedAt: '2026-12-08T10:09:00Z', allReady: true }),
        order('D', { oldestQueuedAt: '2026-12-08T10:03:00Z', allReady: true }),
      ],
    });
    renderExpo();
    const titles = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    expect(titles).toEqual(['Sto D', 'Sto C', 'Sto B', 'Sto A']);
    expect(screen.getAllByText('SVE SPREMNO')).toHaveLength(2);
  });

  it('keeps a deterministic order when one timestamp is invalid', () => {
    setSync({
      orders: [
        order('A', { oldestQueuedAt: '2026-12-08T10:05:00Z' }),
        order('X', { oldestQueuedAt: 'garbage' }),
        order('B', { oldestQueuedAt: '2026-12-08T10:01:00Z' }),
        order('R', { oldestQueuedAt: '2026-12-08T10:09:00Z', allReady: true }),
      ],
    });
    renderExpo();
    const titles = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    // Invalid counts as oldest, so it sits after ready orders but before dated ones.
    expect(titles).toEqual(['Sto R', 'Sto X', 'Sto B', 'Sto A']);
  });

  it('a refused read (licence lock) shows neither "Povezano" nor "Bez veze"', () => {
    setSync({ orders: [order('A')], refused: true });
    renderExpo();
    expect(screen.queryByText('Bez veze')).toBeNull();
    expect(screen.queryByText('Povezano')).toBeNull();
    expect(screen.getByText('Sto A')).toBeInTheDocument();
  });

  it.each([
    ['blocked', 'Licenca je blokirana. Obratite se podršci.'],
    ['none', 'Nema aktivne licence. Obratite se podršci.'],
  ] as const)(
    'a %s lock shows no orders and no "no orders" claim, only its message',
    (lock, message) => {
      // A lock raised elsewhere (a Station bump) while this screen still holds orders.
      useKDSStore.setState({ licenceLocked: lock });
      setSync({ orders: [order('A')], cachedAt: Date.now() });
      renderExpo();
      expect(screen.queryByText('Sto A')).toBeNull();
      expect(screen.queryByText(/Poslednje stanje/)).toBeNull();
      expect(screen.queryByText('Nema narudžbi u pripremi')).toBeNull();
      // Only the banner speaks: no second message under it.
      expect(screen.queryByText('Narudžbe trenutno nisu dostupne')).toBeNull();
      expect(screen.getByTestId('licence-banner')).toHaveTextContent(message);

      // Control: the same orders under a real expiry stay on screen.
      act(() => useKDSStore.setState({ licenceLocked: 'expired' }));
      expect(screen.getByText('Sto A')).toBeInTheDocument();
    }
  );

  it.each(['blocked', 'none'] as const)(
    'a %s lock does not announce orders to a screen reader either',
    (lock) => {
      useKDSStore.setState({ licenceLocked: lock });
      setSync({ orders: [order('A')] });
      const { rerender } = renderExpo();
      setSync({ orders: [order('A', { allReady: true })] });
      rerender(
        <MemoryRouter>
          <Expo />
        </MemoryRouter>
      );
      expect(screen.queryByText(/Spremno za izdavanje/)).toBeNull();
    }
  );

  it('a plain outage still says "Bez veze"', () => {
    setSync({ orders: [order('A')], error: 'Nema veze sa serverom.' });
    renderExpo();
    expect(screen.getByText('Bez veze')).toBeInTheDocument();
  });

  it('labels a saved snapshot with its time and never as live', () => {
    setSync({
      orders: [order('A')],
      refused: true,
      lastUpdatedAt: null,
      cachedAt: new Date('2026-12-13T09:41:00').getTime(),
    });
    renderExpo();
    expect(screen.getByText(/Poslednje stanje 09:41/)).toHaveTextContent('Nije uživo.');
    expect(screen.getByText('Sto A')).toBeInTheDocument();
  });

  it('does not claim "no orders" when nothing could be loaded', () => {
    setSync({ refused: true, lastUpdatedAt: null });
    renderExpo();
    expect(screen.getByText('Narudžbe trenutno nisu dostupne')).toBeInTheDocument();
    expect(screen.queryByText('Nema narudžbi u pripremi')).toBeNull();
  });

  it('does not claim "no orders" when the last read was empty and the link then failed', () => {
    setSync({ orders: [], lastUpdatedAt: 1, error: 'Nema veze sa serverom.' });
    renderExpo();
    expect(screen.getByText('Narudžbe trenutno nisu dostupne')).toBeInTheDocument();
    expect(screen.queryByText('Nema narudžbi u pripremi')).toBeNull();
  });

  it('says Nije uživo od HH:MM when the gateway answered from its own copy', () => {
    setSync({
      orders: [order('A')],
      localCopy: { since: new Date('2026-12-23T09:41:00').toISOString(), empty: false },
    });
    renderExpo();
    expect(screen.getByText('Nije uživo od 09:41')).toBeInTheDocument();
    expect(screen.getByText('Sto A')).toBeInTheDocument();
  });

  it('says Nije uživo without a time when the gateway never had the cloud view', () => {
    setSync({ orders: [order('A')], localCopy: { since: null, empty: false } });
    renderExpo();
    expect(screen.getByText('Nije uživo')).toBeInTheDocument();
  });

  it('an empty local answer with nothing ever copied is not claimed to be a quiet kitchen', () => {
    setSync({ orders: [], localCopy: { since: null, empty: true } });
    renderExpo();
    expect(screen.getByText(/Lokalna kopija još nije popunjena/)).toBeInTheDocument();
    expect(screen.queryByText('Nema narudžbi u pripremi')).toBeNull();
  });

  it('an empty local answer that WAS copied is a quiet kitchen, dated', () => {
    setSync({
      orders: [],
      localCopy: { since: new Date('2026-12-23T09:41:00').toISOString(), empty: false },
    });
    renderExpo();
    expect(screen.getByText('Nema narudžbi u pripremi')).toBeInTheDocument();
    expect(screen.getByText('Nije uživo od 09:41')).toBeInTheDocument();
  });

  it('shows the empty state', () => {
    renderExpo();
    expect(screen.getByText('Nema narudžbi u pripremi')).toBeInTheDocument();
    expect(screen.getByText('Povezano')).toBeInTheDocument();
  });

  it('shows loading before the first response', () => {
    setSync({ loading: true, lastUpdatedAt: null });
    renderExpo();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toHaveTextContent('Učitavanje…');
  });

  it('keeps orders and shows the error banner when a poll fails', () => {
    setSync({ orders: [order('A')], error: 'Nema veze sa serverom.' });
    renderExpo();
    expect(screen.getByText('Nema veze sa serverom.')).toHaveAttribute('role', 'alert');
    expect(screen.getByText('Sto A')).toBeInTheDocument();
    expect(screen.getByText('Bez veze')).toBeInTheDocument();
  });

  it('marks the kept orders as stale with the last good time when polls keep failing', () => {
    setSync({
      orders: [order('A')],
      error: 'Nema veze sa serverom.',
      lastUpdatedAt: new Date('2026-12-13T10:15:30').getTime(),
    });
    renderExpo();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toHaveTextContent(/zastarjeli.*10:15:30/);
  });

  it('shows no stale notice while polls succeed', () => {
    setSync({ orders: [order('A')] });
    renderExpo();
    expect(notices()).toEqual([]);
  });

  it('asks for a location when none is set', () => {
    useSettingsStore.setState({ locationId: '' });
    renderExpo();
    expect(screen.getByText('Nije podešena lokacija')).toBeInTheDocument();
  });

  it('keeps a Nazad link to the dashboard on a gateway screen', () => {
    vi.stubEnv('VITE_SERVED_BY_GATEWAY', '1');
    try {
      renderExpo();
      expect(screen.getByRole('link', { name: /Nazad/ })).toHaveAttribute('href', '/dashboard');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('shows a back link to the dashboard outside the gateway', () => {
    renderExpo();
    expect(screen.getByLabelText('Nazad na stanice')).toHaveAttribute('href', '/dashboard');
  });

  it('renders no <main> of its own (Layout supplies the only one)', () => {
    setSync({ orders: [order('A')] });
    renderExpo();
    expect(screen.queryByRole('main')).toBeNull();
  });
});
