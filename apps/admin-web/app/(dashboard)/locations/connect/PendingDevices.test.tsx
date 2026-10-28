import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { apiClient } from '@/api/client';
import type { KitchenStationOption, TerminalRequestView } from '@/types';

const approve = vi.fn();
const reject = vi.fn();
const refetch = vi.fn();
let requests: TerminalRequestView[] | undefined;
let requestsLoading = false;
let requestsError = false;
const requestsFor = vi.fn();

vi.mock('@/hooks', () => ({
  useTerminalRequests: (locationId: string | null) => {
    requestsFor(locationId);
    return { data: requests, isLoading: requestsLoading, isError: requestsError, refetch };
  },
  useApproveTerminalRequest: () => ({ mutateAsync: approve, isPending: false }),
  useRejectTerminalRequest: () => ({ mutateAsync: reject, isPending: false }),
}));

import { PendingDevices } from './PendingDevices';

const ONE_STATION: KitchenStationOption[] = [{ id: 'st-1', name: 'Roštilj', code: 'RST' }];
const TWO_STATIONS: KitchenStationOption[] = [
  ...ONE_STATION,
  { id: 'st-2', name: 'Hladna kuhinja', code: 'HLD' },
];

function request(overrides: Partial<TerminalRequestView>): TerminalRequestView {
  return {
    id: 'req-1',
    deviceType: 'pos',
    suggestedName: 'Kasa 1',
    verificationCode: '482173',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    duplicateCode: false,
    ...overrides,
  };
}

// Refusals are built by the real api client from a failed response, so the `code` and message the
// panel reads cannot drift from what production throws.
async function refusal(code: string, message: string, status: number) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: false, status, json: async () => ({ code, message }) })
  );
  try {
    // GET: a POST would first bootstrap the session through the same stubbed fetch.
    await apiClient.get('/devices/terminal-requests/req-1');
    throw new Error('expected a refusal');
  } catch (e) {
    return e as Error;
  } finally {
    vi.unstubAllGlobals();
  }
}

function cards() {
  return screen.getAllByTestId('pending-device');
}

function renderPanel(
  stations: KitchenStationOption[] = TWO_STATIONS,
  gatewayUrl: string | null = 'http://192.168.1.50:3100'
) {
  return render(<PendingDevices locationId="loc-2" stations={stations} gatewayUrl={gatewayUrl} />);
}

describe('PendingDevices', () => {
  beforeEach(() => {
    requests = [];
    requestsLoading = false;
    requestsError = false;
    approve.mockReset().mockResolvedValue({ terminalDeviceId: 'term-1' });
    reject.mockReset().mockResolvedValue({});
    refetch.mockReset();
    requestsFor.mockReset();
  });

  it('asks the cloud for the requests of this location and shows where a new device goes', () => {
    renderPanel();
    expect(requestsFor).toHaveBeenCalledWith('loc-2');
    expect(screen.getByRole('heading', { name: 'Dodavanje uređaja' })).toBeTruthy();
    expect(
      screen.getByText(
        'Na novoj kasi ili kuhinjskom ekranu otvorite ovu adresu ili skenirajte QR kod:'
      )
    ).toBeTruthy();
    const link = screen.getByRole('link', { name: 'http://192.168.1.50:3100' });
    expect(link.getAttribute('href')).toBe('http://192.168.1.50:3100');
    expect(screen.getByRole('img', { name: /QR/ })).toBeTruthy();
  });

  it('says plainly that the address is not known yet instead of drawing an empty QR', () => {
    renderPanel(TWO_STATIONS, null);
    expect(screen.queryByRole('img', { name: /QR/ })).toBeNull();
    expect(screen.getByText('Adresa gateway-a još nije poznata.')).toBeTruthy();
  });

  it('shows the empty state when nobody is waiting', () => {
    renderPanel();
    expect(screen.getByText('Nijedan uređaj ne čeka odobrenje.')).toBeTruthy();
  });

  it('does not claim "nobody is waiting" while the list cannot be read', () => {
    requests = undefined;
    requestsError = true;
    renderPanel();
    expect(screen.queryByText('Nijedan uređaj ne čeka odobrenje.')).toBeNull();
    expect(screen.getByRole('alert').textContent).toMatch(/nije dostupna/);
  });

  it('two pending requests render two cards with grouped codes', () => {
    requests = [
      request({ id: 'req-1', suggestedName: 'Kasa 1', verificationCode: '482173' }),
      request({
        id: 'req-2',
        suggestedName: 'Kuhinja 1',
        deviceType: 'kds',
        verificationCode: '905512',
      }),
    ];
    renderPanel();
    const [first, second] = cards();
    expect(within(first).getByText('Novi uređaj čeka: Kasa 1')).toBeTruthy();
    expect(within(first).getByText('Broj za proveru')).toBeTruthy();
    expect(within(first).getByTestId('verification-code').textContent).toBe('48 21 73');
    expect(within(first).getByText('Da li je isti broj na uređaju?')).toBeTruthy();
    expect(within(second).getByText('Novi uređaj čeka: Kuhinja 1')).toBeTruthy();
    expect(within(second).getByTestId('verification-code').textContent).toBe('90 55 12');
  });

  it('prefills the name with the suggested one and approves a till with that name only', async () => {
    requests = [request({ id: 'req-1', suggestedName: 'Kasa 1' })];
    renderPanel();
    const name = screen.getByLabelText('Naziv uređaja') as HTMLInputElement;
    expect(name.value).toBe('Kasa 1');
    fireEvent.change(name, { target: { value: 'Kasa šank' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Odobri' }));
    });
    expect(approve).toHaveBeenCalledWith({ id: 'req-1', name: 'Kasa šank' });
  });

  it('a till has no station question', () => {
    requests = [request({ deviceType: 'pos' })];
    renderPanel();
    expect(screen.queryByLabelText('Za koju stanicu?')).toBeNull();
  });

  it('Odobri on a kitchen screen without a station is disabled and says why', () => {
    requests = [request({ deviceType: 'kds', suggestedName: 'Kuhinja 1' })];
    renderPanel(TWO_STATIONS);
    const station = screen.getByLabelText('Za koju stanicu?') as HTMLSelectElement;
    expect(station.value).toBe('');
    expect((screen.getByRole('button', { name: 'Odobri' }) as HTMLButtonElement).disabled).toBe(
      true
    );
    expect(screen.getByText('Prvo izaberite stanicu.')).toBeTruthy();
  });

  it('with exactly one station it is preselected and Odobri sends it', async () => {
    requests = [request({ id: 'req-7', deviceType: 'kds', suggestedName: 'Kuhinja 1' })];
    renderPanel(ONE_STATION);
    const station = screen.getByLabelText('Za koju stanicu?') as HTMLSelectElement;
    expect(station.value).toBe('st-1');
    expect(screen.queryByText('Prvo izaberite stanicu.')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Odobri' }));
    });
    expect(approve).toHaveBeenCalledWith({
      id: 'req-7',
      name: 'Kuhinja 1',
      kitchenStationId: 'st-1',
    });
  });

  it('clicking Odobri after choosing a station calls approve with { name, kitchenStationId }', async () => {
    requests = [request({ id: 'req-3', deviceType: 'kds', suggestedName: 'Kuhinja 1' })];
    renderPanel(TWO_STATIONS);
    fireEvent.change(screen.getByLabelText('Za koju stanicu?'), { target: { value: 'st-2' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Odobri' }));
    });
    expect(approve).toHaveBeenCalledWith({
      id: 'req-3',
      name: 'Kuhinja 1',
      kitchenStationId: 'st-2',
    });
  });

  it('an empty name cannot be approved', () => {
    requests = [request({})];
    renderPanel();
    fireEvent.change(screen.getByLabelText('Naziv uređaja'), { target: { value: '   ' } });
    expect((screen.getByRole('button', { name: 'Odobri' }) as HTMLButtonElement).disabled).toBe(
      true
    );
    expect(approve).not.toHaveBeenCalled();
  });

  it('a 409 REQUEST_NOT_PENDING shows the server message and refetches the list', async () => {
    requests = [request({ id: 'req-1' })];
    approve.mockRejectedValue(
      await refusal('REQUEST_NOT_PENDING', 'O ovom zahtevu je već odlučeno.', 409)
    );
    renderPanel();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Odobri' }));
    });
    expect(screen.getByRole('alert').textContent).toContain('O ovom zahtevu je već odlučeno.');
    expect(refetch).toHaveBeenCalled();
  });

  it('any other refusal shows the server message without inventing success', async () => {
    requests = [request({ id: 'req-1', deviceType: 'kds' })];
    approve.mockRejectedValue(
      await refusal('STATION_OTHER_LOCATION', 'Stanica ne pripada ovom lokalu.', 400)
    );
    renderPanel(ONE_STATION);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Odobri' }));
    });
    expect(screen.getByRole('alert').textContent).toContain('Stanica ne pripada ovom lokalu.');
    expect(refetch).not.toHaveBeenCalled();
  });

  it('Odbij rejects that request', async () => {
    requests = [request({ id: 'req-1' }), request({ id: 'req-2', suggestedName: 'Kasa 2' })];
    renderPanel();
    await act(async () => {
      fireEvent.click(within(cards()[1]).getByRole('button', { name: 'Odbij' }));
    });
    expect(reject).toHaveBeenCalledWith('req-2');
    expect(approve).not.toHaveBeenCalled();
  });

  it('a refused Odbij shows its message and refetches on REQUEST_NOT_PENDING', async () => {
    requests = [request({ id: 'req-1' })];
    reject.mockRejectedValue(
      await refusal('REQUEST_NOT_PENDING', 'O ovom zahtevu je već odlučeno.', 409)
    );
    renderPanel();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Odbij' }));
    });
    expect(screen.getByRole('alert').textContent).toContain('O ovom zahtevu je već odlučeno.');
    expect(refetch).toHaveBeenCalled();
  });

  it('a duplicate pair disables Odobri on both cards and warns, but either can be rejected', () => {
    requests = [
      request({ id: 'req-1', duplicateCode: true }),
      request({ id: 'req-2', suggestedName: 'Kasa 2', duplicateCode: true }),
    ];
    renderPanel();
    for (const card of cards()) {
      expect(
        within(card).getByText('Dva uređaja imaju isti broj. Odbijte onaj koji ne prepoznajete.')
      ).toBeTruthy();
      expect(
        (within(card).getByRole('button', { name: 'Odobri' }) as HTMLButtonElement).disabled
      ).toBe(true);
      expect(
        (within(card).getByRole('button', { name: 'Odbij' }) as HTMLButtonElement).disabled
      ).toBe(false);
    }
  });

  describe('a decision in flight', () => {
    const odobri = () => screen.getByRole('button', { name: 'Odobri' }) as HTMLButtonElement;

    it('a second click after a successful approve never reaches the cloud', async () => {
      // The mock list keeps the card, as the real one does until its refetch lands.
      requests = [request({ id: 'req-1' })];
      renderPanel();
      await act(async () => {
        fireEvent.click(odobri());
      });
      await act(async () => {
        fireEvent.click(odobri());
      });
      expect(approve).toHaveBeenCalledTimes(1);
      expect(odobri().disabled).toBe(true);
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('busy blocks a second approve while the first is still pending', async () => {
      requests = [request({ id: 'req-1' })];
      let finish!: (v: unknown) => void;
      approve.mockReturnValue(new Promise((r) => (finish = r)));
      renderPanel();
      await act(async () => {
        fireEvent.click(odobri());
      });
      expect(odobri().disabled).toBe(true);
      expect((screen.getByRole('button', { name: 'Odbij' }) as HTMLButtonElement).disabled).toBe(
        true
      );
      await act(async () => {
        fireEvent.click(odobri());
        fireEvent.click(screen.getByRole('button', { name: 'Odbij' }));
      });
      expect(approve).toHaveBeenCalledTimes(1);
      expect(reject).not.toHaveBeenCalled();
      await act(async () => {
        finish({ terminalDeviceId: 'term-1' });
      });
    });

    it('two clicks in the same frame send one approve', async () => {
      requests = [request({ id: 'req-1' })];
      approve.mockReturnValue(new Promise(() => {}));
      renderPanel();
      await act(async () => {
        const button = odobri();
        fireEvent.click(button);
        fireEvent.click(button);
      });
      expect(approve).toHaveBeenCalledTimes(1);
    });

    it('a refused approve releases the card so the owner can act on the message', async () => {
      requests = [request({ id: 'req-1', deviceType: 'kds' })];
      approve.mockRejectedValue(
        await refusal('STATION_OTHER_LOCATION', 'Stanica ne pripada ovom lokalu.', 400)
      );
      renderPanel(ONE_STATION);
      await act(async () => {
        fireEvent.click(odobri());
      });
      expect(odobri().disabled).toBe(false);
      expect((screen.getByRole('button', { name: 'Odbij' }) as HTMLButtonElement).disabled).toBe(
        false
      );
    });
  });

  it('an errored list disables both decisions on the last known cards, and says why', async () => {
    requests = [request({ id: 'req-1' })];
    requestsError = true;
    renderPanel();
    const reason = screen.getByText(
      'Veza sa serverom je prekinuta. Sačekajte da se spisak osveži.'
    );
    for (const name of ['Odobri', 'Odbij']) {
      const button = screen.getByRole('button', { name }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect(button.getAttribute('aria-describedby')?.split(' ')).toContain(reason.id);
    }
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Odobri' }));
      fireEvent.click(screen.getByRole('button', { name: 'Odbij' }));
    });
    expect(approve).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();
  });

  it('the duplicate warning is what describes the disabled Odobri', () => {
    requests = [request({ id: 'req-1', duplicateCode: true })];
    renderPanel();
    const warning = screen.getByText(
      'Dva uređaja imaju isti broj. Odbijte onaj koji ne prepoznajete.'
    );
    expect(warning.id).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Odobri' }).getAttribute('aria-describedby')?.split(' ')
    ).toContain(warning.id);
  });

  it('the empty state is calm: no spinner next to "nobody is waiting"', () => {
    renderPanel();
    const empty = screen.getByText('Nijedan uređaj ne čeka odobrenje.');
    expect(empty.querySelector('.animate-spin')).toBeNull();
  });

  it('copy is ekavian and holds the exact strings', () => {
    const source = readFileSync(join(__dirname, 'PendingDevices.tsx'), 'utf8');
    expect(source).not.toMatch(/[Pp]rovjer|ovdje|vrijem|mjest|uvijek/);
    expect(source).toContain('Nijedan uređaj ne čeka odobrenje.');
    expect(source).toContain('Da li je isti broj na uređaju?');
  });
});
