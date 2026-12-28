import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

vi.mock('./AuthProvider', () => ({ useAuth: () => ({ logout: vi.fn() }) }));

import { Header } from './Header';
import { useKDSStore } from '@/stores/kdsStore';

const board = (extra: object) =>
  ({ station: { id: 's1', code: 'K', name: 'Kuhinja' }, orders: [], ...extra }) as never;

function chip() {
  render(
    <MemoryRouter>
      <Header />
    </MemoryRouter>
  );
  return screen.getByText(/uživo|Oflajn/i);
}

beforeEach(() => {
  useKDSStore.setState({
    stationId: 's1',
    locationId: 'l1',
    orders: [],
    cachedAt: null,
    licenceLocked: null,
    boardSource: 'cloud',
    boardLastSyncedAt: null,
    mirrorEmpty: false,
    wsLocal: false,
  } as never);
});
afterEach(() => localStorage.clear());

describe('Header live chip', () => {
  it('says "Povezano (lokalno)" while the gateway socket serves the local board (T-044)', () => {
    useKDSStore.getState().setBoard(board({ source: 'local', lastSyncedAt: null }));
    useKDSStore.setState({ isConnected: true, wsLocal: true } as never);
    render(
      <MemoryRouter>
        <Header />
      </MemoryRouter>
    );
    expect(screen.getByText('Povezano (lokalno)')).toBeInTheDocument();
    expect(screen.queryByText(/Nije uživo/)).not.toBeInTheDocument();
  });

  it('says Nije uživo without "od" for a local board never synced', () => {
    useKDSStore.getState().setBoard(board({ source: 'local', lastSyncedAt: null }));
    expect(chip().textContent).toBe('Nije uživo');
  });

  it('adds the local sync time when the local board has one', () => {
    useKDSStore
      .getState()
      .setBoard(
        board({ source: 'local', lastSyncedAt: new Date('2026-12-23T09:41:00').toISOString() })
      );
    expect(chip().textContent).toBe('Nije uživo od 09:41');
  });

  it('stays Uživo for a cloud board and for an absent source', () => {
    useKDSStore.getState().setBoard(board({ source: 'cloud' }));
    expect(chip().textContent).toBe('Uživo');
    document.body.innerHTML = '';
    useKDSStore.getState().setBoard(board({}));
    expect(chip().textContent).toBe('Uživo');
  });

  it('says Nije uživo for a saved snapshot', () => {
    useKDSStore.setState({
      isConnected: true,
      cachedAt: new Date('2026-12-23T09:41:00').getTime(),
    } as never);
    expect(chip().textContent).toBe('Nije uživo od 09:41');
  });
});

describe('kdsStore mirrorEmpty', () => {
  it('reads absent as false and true as true', () => {
    useKDSStore.getState().setBoard(board({ mirrorEmpty: true }));
    expect(useKDSStore.getState().mirrorEmpty).toBe(true);
    useKDSStore.getState().setBoard(board({}));
    expect(useKDSStore.getState().mirrorEmpty).toBe(false);
  });
});
