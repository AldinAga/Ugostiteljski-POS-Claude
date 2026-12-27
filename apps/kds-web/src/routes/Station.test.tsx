import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { act, render, screen } from '@testing-library/react';
import { CONNECTION_LOSS_THRESHOLD_MS } from '@/hooks/useConnectionLossAlert';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

vi.mock('@/hooks/useBoardSync', () => ({ useBoardSync: vi.fn(() => ({ readRefused: false })) }));
// The banner's status read stays pending: these tests set the lock themselves.
vi.mock('@/api/endpoints', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/endpoints')>()),
  licenceApi: { status: () => new Promise(() => {}) },
}));

vi.mock('@/utils/sound', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/sound')>()),
  isAudioLocked: vi.fn(() => false),
}));

import { Station } from './Station';
import { useBoardSync } from '@/hooks/useBoardSync';
import { isAudioLocked } from '@/utils/sound';

function renderStation() {
  return render(
    <MemoryRouter initialEntries={['/station/st-1']}>
      <Routes>
        <Route path="/station/:stationId" element={<Station />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('Station offline', () => {
  beforeEach(() => {
    useKDSStore.setState({
      // The route's station: a different one would make Station's setStation clear the board.
      stationId: 'st-1',
      orders: [],
      isConnected: false,
      lastUpdatedAt: null,
      licenceLocked: null,
      readFailed: false,
      cachedAt: null,
    } as never);
    useSettingsStore.setState({ locationId: 'loc-1', fullscreen: false });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('keeps orders visible and marks them stale with the last sync time while offline', () => {
    useKDSStore.setState({
      orders: [
        {
          orderId: 'o1',
          orderNumber: '1',
          status: 'sent',
          type: 'normal',
          elapsedSeconds: 5,
          items: [],
          readyItems: [],
        },
      ],
      isConnected: false,
      lastUpdatedAt: new Date('2026-12-13T10:15:30').getTime(),
    } as never);
    renderStation();
    expect(screen.getByText('Bez veze')).toBeInTheDocument();
    // Station also renders the sr-only new-order announcer (role=status), so target the stale notice by text.
    expect(screen.getByText(/zastarjeli/)).toHaveTextContent(/zastarjeli.*10:15:30/);
    expect(screen.getByText('#1')).toBeInTheDocument();
  });

  it('raises no connection-loss alarm when the WS is down but the poll keeps answering', () => {
    vi.useFakeTimers();
    useKDSStore.setState({
      wsConnected: false,
      isConnected: true,
      lastUpdatedAt: Date.now(),
      readFailed: false,
    } as never);
    renderStation();
    act(() => void vi.advanceTimersByTime(CONNECTION_LOSS_THRESHOLD_MS + 1000));
    expect(screen.queryByText(/Veza sa serverom je prekinuta/)).not.toBeInTheDocument();
    act(() => useKDSStore.setState({ readFailed: true } as never));
    act(() => void vi.advanceTimersByTime(CONNECTION_LOSS_THRESHOLD_MS + 1000));
    expect(screen.getByText(/Veza sa serverom je prekinuta/)).toBeInTheDocument();
  });

  it('labels a saved snapshot with its time and ages its tickets from the snapshot', () => {
    const savedAt = new Date('2026-12-13T09:41:00').getTime();
    vi.spyOn(Date, 'now').mockReturnValue(savedAt + 60_000);
    useKDSStore.setState({
      orders: [
        {
          orderId: 'o1',
          orderNumber: '1',
          status: 'sent',
          type: 'normal',
          elapsedSeconds: 5,
          items: [],
          readyItems: [],
        },
      ],
      cachedAt: savedAt,
    } as never);
    renderStation();
    vi.mocked(Date.now).mockRestore();
    expect(screen.getByText(/Poslednje stanje 09:41/)).toHaveTextContent('Nije uživo.');
    expect(screen.getByText('#1')).toBeInTheDocument();
    // 5 s at the snapshot + 60 s since: the ticket must not look younger than it is.
    expect(screen.getByText('01:05')).toBeInTheDocument();
  });

  it('keeps ageing tickets through an outage and takes the server age when the board returns, without adding the offset twice', () => {
    vi.useFakeTimers();
    const order = (elapsedSeconds: number) => ({
      orderId: 'o1',
      orderNumber: '1',
      status: 'sent',
      type: 'normal',
      elapsedSeconds,
      items: [],
      readyItems: [],
    });
    useKDSStore.setState({
      orders: [order(60)],
      isConnected: true,
      lastUpdatedAt: Date.now(),
    } as never);
    renderStation();
    expect(screen.getByText('01:00')).toBeInTheDocument();
    // The link drops: no new board, the clock still runs.
    act(() => void vi.advanceTimersByTime(30_000));
    expect(screen.getByText('01:30')).toBeInTheDocument();
    // The board returns with the server's own age: shown as is, not 100 s + the 30 s already elapsed.
    act(() => useKDSStore.setState({ orders: [order(100)], lastUpdatedAt: Date.now() } as never));
    expect(screen.getByText('01:40')).toBeInTheDocument();
  });

  it('promises reading only while the board is served live; a refused or failed read promises nothing', () => {
    const syncMock = vi.mocked(useBoardSync);
    const READABLE =
      'Licenca je istekla. Postojeće narudžbe možete pregledati i završavati; nove narudžbe i izmene su zaključane.';
    const UNREAD = 'Licenca je istekla. Obratite se podršci.';
    const bannerText = () => screen.getByTestId('licence-banner').textContent;
    useKDSStore.setState({ licenceLocked: 'expired', lastUpdatedAt: Date.now() } as never);
    const { unmount } = renderStation();
    expect(bannerText()).toBe(READABLE);
    act(() => useKDSStore.setState({ readFailed: true } as never));
    expect(bannerText()).toBe(UNREAD);
    unmount();

    syncMock.mockReturnValue({ readRefused: true });
    useKDSStore.setState({ readFailed: false } as never);
    const second = renderStation();
    expect(bannerText()).toBe(UNREAD);
    second.unmount();

    // A saved snapshot after a restart is not a loaded board either.
    syncMock.mockReturnValue({ readRefused: false });
    useKDSStore.setState({ lastUpdatedAt: null, cachedAt: Date.now() } as never);
    renderStation();
    expect(bannerText()).toBe(UNREAD);
  });

  it('does not claim "no orders" when nothing could be loaded', () => {
    useKDSStore.setState({ licenceLocked: 'expired', cachedAt: null } as never);
    renderStation();
    expect(screen.getByText('Narudžbe trenutno nisu dostupne')).toBeInTheDocument();
    expect(screen.queryByText('Nema aktivnih narudžbi')).toBeNull();
  });

  it('says the local copy is not filled yet when the gateway reports mirrorEmpty, else the old text', () => {
    useKDSStore.setState({ lastUpdatedAt: Date.now(), mirrorEmpty: true } as never);
    const { unmount } = renderStation();
    expect(
      screen.getByText('Lokalna kopija još nije popunjena. Sačekaj vezu sa oblakom.')
    ).toBeInTheDocument();
    expect(screen.queryByText('Nema aktivnih narudžbi')).toBeNull();
    unmount();

    useKDSStore.setState({ mirrorEmpty: false } as never);
    renderStation();
    expect(screen.getByText('Nema aktivnih narudžbi')).toBeInTheDocument();
    expect(screen.queryByText(/Lokalna kopija/)).toBeNull();
  });

  it.each([
    ['blocked', 'Licenca je blokirana. Obratite se podršci.'],
    ['none', 'Nema aktivne licence. Obratite se podršci.'],
  ])('a %s lock shows no tickets, counts or snapshot label, only its message', (lock, message) => {
    // Set directly, past the store actions that already empty the board: the screen itself must hide it.
    useKDSStore.setState({
      orders: [
        {
          orderId: 'o1',
          orderNumber: '1',
          status: 'sent',
          type: 'normal',
          elapsedSeconds: 5,
          items: [],
          readyItems: [],
        },
      ],
      isConnected: false,
      lastUpdatedAt: Date.now(),
      cachedAt: Date.now(),
      licenceLocked: lock,
    } as never);
    renderStation();
    expect(screen.queryByText('#1')).toBeNull();
    expect(screen.queryByText(/Poslednje stanje/)).toBeNull();
    expect(screen.queryByText(/zastarjeli/)).toBeNull();
    expect(screen.queryByText('Nema aktivnih narudžbi')).toBeNull();
    // Only the banner speaks: no second message under it.
    expect(screen.queryByText('Narudžbe trenutno nisu dostupne')).toBeNull();
    expect(screen.queryByText(/Narudžbe:/)).toBeNull();
    expect(screen.getByTestId('licence-banner')).toHaveTextContent(message);

    // Control: the same board under a real expiry stays on screen.
    act(() => useKDSStore.setState({ licenceLocked: 'expired' } as never));
    expect(screen.getByText('#1')).toBeInTheDocument();
  });

  it('under the licence lock the status chip says neither Povezano nor Bez veze', () => {
    useKDSStore.setState({ isConnected: false, licenceLocked: 'expired', cachedAt: null } as never);
    renderStation();
    expect(screen.queryByText('Bez veze')).toBeNull();
    expect(screen.queryByText('Povezano')).toBeNull();
  });

  it('under the licence lock a dead WS does not tell the kitchen to check the network', async () => {
    vi.useFakeTimers();
    try {
      useKDSStore.setState({ wsConnected: false, licenceLocked: 'expired' } as never);
      renderStation();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CONNECTION_LOSS_THRESHOLD_MS + 1000);
      });
      expect(screen.queryByText(/Provjerite mrežu/)).toBeNull();

      // Control: the same dead link without the lock does raise it.
      act(() => useKDSStore.setState({ licenceLocked: null }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CONNECTION_LOSS_THRESHOLD_MS + 1000);
      });
      expect(screen.getByText(/Provjerite mrežu/)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a real outage after the lock shows the chip and raises the alarm again', async () => {
    vi.useFakeTimers();
    useKDSStore.setState({
      wsConnected: false,
      isConnected: false,
      licenceLocked: 'expired',
      error: null,
      readFailed: false,
    } as never);
    renderStation();
    expect(screen.queryByText('Bez veze')).toBeNull();
    act(() =>
      useKDSStore.setState({ error: 'Nije moguće učitati narudžbe.', readFailed: true } as never)
    );
    expect(screen.getByText('Bez veze')).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONNECTION_LOSS_THRESHOLD_MS + 1000);
    });
    expect(screen.getByText(/Provjerite mrežu/)).toBeInTheDocument();
  });

  it('the lock-only state does not hang on the shared error text', () => {
    useKDSStore.setState({
      isConnected: false,
      licenceLocked: 'expired',
      readFailed: false,
    } as never);
    renderStation();
    // After mount: setStation clears the error on entry.
    act(() => useKDSStore.setState({ error: 'tekst iz drugog izvora' } as never));
    expect(screen.queryByText('Bez veze')).toBeNull();
  });

  it('shows no stale notice while connected', () => {
    useKDSStore.setState({ isConnected: true, lastUpdatedAt: Date.now() } as never);
    renderStation();
    expect(screen.queryByText(/zastarjeli/)).toBeNull();
  });
});

describe('Station', () => {
  it('links to the Expo screen', () => {
    render(
      <MemoryRouter initialEntries={['/station/st-1']}>
        <Routes>
          <Route path="/station/:stationId" element={<Station />} />
        </Routes>
      </MemoryRouter>
    );
    expect(screen.getByRole('link', { name: 'Expo' })).toHaveAttribute('href', '/expo');
  });

  it('renders no <main> of its own (Layout supplies the only one)', () => {
    useKDSStore.setState({
      orders: [
        {
          orderId: 'o1',
          orderNumber: '1',
          status: 'sent',
          type: 'normal',
          elapsedSeconds: 5,
          items: [],
          readyItems: [],
        },
      ],
      isConnected: true,
      lastUpdatedAt: Date.now(),
    } as never);
    renderStation();
    expect(screen.getByText('#1')).toBeInTheDocument();
    expect(screen.queryByRole('main')).toBeNull();
  });

  it('tells the cook to tap while the browser still blocks the sound, only when sound is on', () => {
    const HINT = 'Zvuk je zaključan: dodirnite ekran za zvuk';
    vi.mocked(isAudioLocked).mockReturnValue(true);
    useSettingsStore.setState({ soundEnabled: true });
    const { unmount } = renderStation();
    // Text with a mute sign, outside the announcer's live region: not colour alone, not spoken per tick.
    const hint = screen.getByText(new RegExp(HINT));
    expect(hint.textContent).toBe(`🔇 ${HINT}`);
    expect(hint.closest('[aria-live]')).toBeNull();
    unmount();

    // Control: switched off, a locked context is no news.
    useSettingsStore.setState({ soundEnabled: false });
    const second = renderStation();
    expect(screen.queryByText(new RegExp(HINT))).toBeNull();
    second.unmount();

    // Control: unlocked, nothing to say.
    vi.mocked(isAudioLocked).mockReturnValue(false);
    useSettingsStore.setState({ soundEnabled: true });
    renderStation();
    expect(screen.queryByText(new RegExp(HINT))).toBeNull();
  });
});

describe('Station counters and held items (site-gateway #442)', () => {
  beforeEach(() => {
    useSettingsStore.setState({ locationId: 'loc-1', fullscreen: false });
  });

  it('counts neither a held item nor an order that only hosts held items', () => {
    const base = { productName: 'Jelo', modifiers: [], elapsedSeconds: 5, slaState: 'ok' };
    const heldItem = { ...base, status: 'cancelled', offBoard: true, syncFailed: true };
    const orderOf = (orderId: string, orderNumber: string, items: unknown[]) => ({
      orderId,
      orderNumber,
      status: 'sent',
      type: 'normal',
      elapsedSeconds: 5,
      slaState: 'ok',
      items,
      readyItems: [],
    });
    useKDSStore.setState({
      orders: [
        orderOf('host', '1', [{ ...heldItem, id: 'h1', syncFailedReason: 'item_cancelled' }]),
        orderOf('live', '2', [
          { ...base, id: 'l1', status: 'sent' },
          { ...heldItem, id: 'h2', syncFailedReason: 'unknown' },
          // Cancelled without the flag (an older gateway): still no work.
          { ...base, id: 'c1', status: 'cancelled' },
        ]),
      ],
      isConnected: true,
      lastUpdatedAt: Date.now(),
      licenceLocked: null,
      readFailed: false,
      cachedAt: null,
    } as never);
    renderStation();
    // Both cards stay on screen; only the counters leave the held ones out.
    expect(screen.getByText('#1')).toBeInTheDocument();
    expect(screen.getByText('#2')).toBeInTheDocument();
    expect(screen.getByText(/Narudžbe:/)).toHaveTextContent('Narudžbe: 1');
    expect(screen.getByText(/Stavke:/)).toHaveTextContent('Stavke: 1');
  });
});
