import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { apiClient } from '@/api/client';
import type { DeviceSummary, GatewayCandidates, LocationDevices, PairingCodeStatus } from '@/types';

const issueGateway = vi.fn();
const issueTerminal = vi.fn();
const revoke = vi.fn();
const replaceGateway = vi.fn();
const locate = vi.fn();
const select = vi.fn();
let status: PairingCodeStatus | undefined;
let devices: LocationDevices | undefined;
let devicesError = false;
let devicesUpdatedAt: number | undefined;
let canManage = true;

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { tenantId: 'tenant-1', permissions: ['*'] } }),
}));

vi.mock('@/components/PermissionGate', () => ({
  usePermission: () => canManage,
}));

vi.mock('@/hooks', () => ({
  useLocations: () => ({
    isLoading: false,
    data: [
      { id: 'loc-1', name: 'Pazarište', code: 'PAZ' },
      { id: 'loc-2', name: 'Bašta', code: 'BAS' },
    ],
  }),
  useGeneratePairingCode: () => ({ mutateAsync: issueGateway, isPending: false }),
  usePairingCodeStatus: (id: string | null) => ({ data: id ? status : undefined }),
  useLocationDevices: (id: string | null) => ({
    data: id ? devices : undefined,
    isError: devicesError,
    dataUpdatedAt: devicesUpdatedAt,
  }),
  useIssueTerminalCode: () => ({ mutateAsync: issueTerminal, isPending: false }),
  useRevokeDevice: () => ({ mutateAsync: revoke, isPending: false }),
  useReplaceGateway: () => ({ mutateAsync: replaceGateway, isPending: false }),
  useKitchenStations: () => ({
    data: [
      { id: 'st-1', name: 'Roštilj', code: 'RST' },
      { id: 'st-2', name: 'Hladna kuhinja', code: 'HLD' },
    ],
  }),
  useGatewayCandidates: () => ({ mutateAsync: locate, isPending: false }),
  useSelectGateway: () => ({ mutateAsync: select, isPending: false }),
}));

import ConnectRestaurantPage from '../page';

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

function terminal(overrides: Partial<DeviceSummary>): DeviceSummary {
  return {
    id: 'dev-1',
    name: 'Kasa 1',
    deviceType: 'pos',
    status: 'linked',
    lastSeenAt: null,
    stationName: null,
    pairedOffline: false,
    ...overrides,
  };
}

function devicesWith(overrides: Partial<LocationDevices> = {}): LocationDevices {
  return {
    gateway: {
      id: 'gw-1',
      name: 'Gateway',
      deviceType: 'site_gateway',
      status: 'online',
      lastSeenAt: minutesAgo(0),
      stationName: null,
      pairedOffline: false,
      lanUrls: ['http://192.168.1.50:3100'],
    },
    terminals: [],
    legacyTerminalCount: 0,
    ...overrides,
  };
}

function statusWith(overrides: Partial<PairingCodeStatus>): PairingCodeStatus {
  return {
    pairingCodeId: 'pc-1',
    deviceType: 'site_gateway',
    locationId: 'loc-2',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    expired: false,
    redeemedAt: null,
    device: null,
    heardFromSince: false,
    ...overrides,
  };
}

async function issueCode() {
  fireEvent.click(screen.getByRole('radio', { name: /Bašta/ }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /Napravi kod za gateway/ }));
  });
}

/** Opens the page on a location that already has a gateway, straight on the devices step. */
async function openDevices() {
  const view = render(<ConnectRestaurantPage />);
  fireEvent.click(screen.getByRole('radio', { name: /Bašta/ }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /Dalje: uređaji/ }));
  });
  return view;
}

describe('Povezivanje restorana wizard', () => {
  beforeEach(() => {
    canManage = true;
    status = undefined;
    devices = undefined;
    devicesError = false;
    devicesUpdatedAt = undefined;
    issueGateway.mockReset();
    issueTerminal.mockReset();
    revoke.mockReset();
    replaceGateway.mockReset();
    replaceGateway.mockResolvedValue({ revokedGatewayIds: ['gw-1'], revokedTerminalIds: [] });
    locate.mockReset();
    select.mockReset();
    issueGateway.mockResolvedValue({
      pairingCodeId: 'pc-1',
      code: 'K7QM3XPA',
      displayCode: 'K7QM 3XPA',
      deviceType: 'site_gateway',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    issueTerminal.mockResolvedValue({
      pairingCodeId: 'pc-2',
      code: 'H4B5WQ9R',
      deviceType: 'pos',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    revoke.mockResolvedValue({});
    locate.mockResolvedValue({ located: false, picked: null, candidates: [] } as GatewayCandidates);
    select.mockResolvedValue({ ok: true });
  });

  it('mints a gateway code for the chosen location and shows it as two groups of four', async () => {
    render(<ConnectRestaurantPage />);
    await issueCode();

    expect(issueGateway).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      locationId: 'loc-2',
      deviceType: 'site_gateway',
    });
    expect(screen.getByTestId('pairing-code').textContent).toBe('K7QM 3XPA');
    expect(
      screen.getByText(
        `Unesite ovaj kod na prvom uređaju u lokalu, na adresi ${window.location.origin}/uredjaj.`
      )
    ).toBeTruthy();
  });

  it('no gateway address input and no token or administrator text', async () => {
    const { unmount } = render(<ConnectRestaurantPage />);
    const seen: string[] = [document.body.textContent ?? ''];
    expect(document.getElementById('gateway-url')).toBeNull();

    await issueCode();
    seen.push(document.body.textContent ?? '');
    expect(document.getElementById('gateway-url')).toBeNull();
    unmount();

    devices = devicesWith({ terminals: [terminal({ status: 'online' })] });
    await openDevices();
    seen.push(document.body.textContent ?? '');
    expect(document.getElementById('gateway-url')).toBeNull();
    expect(screen.queryByLabelText(/Adresa gateway/i)).toBeNull();

    for (const text of seen) expect(text).not.toMatch(/token|administrator/i);
    // The source holds no such line either, so a step the test cannot reach cannot hide one.
    const source = readFileSync(join(__dirname, '..', 'page.tsx'), 'utf8');
    expect(source).not.toMatch(/token|administrator|gateway-url/i);
  });

  describe('Kopiraj kod', () => {
    function env(clipboard: unknown, secure: boolean) {
      Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
      Object.defineProperty(window, 'isSecureContext', { value: secure, configurable: true });
    }
    const copy = async () => {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Kopiraj kod/ }));
      });
    };

    it('copies through the Clipboard API in a secure context and says so', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      env({ writeText }, true);
      render(<ConnectRestaurantPage />);
      await issueCode();
      await copy();
      expect(writeText).toHaveBeenCalledWith('K7QM3XPA');
      expect(screen.getByRole('button', { name: /Kopirano/ })).toBeTruthy();
    });

    it('still copies on plain http (no navigator.clipboard) through the textarea fallback', async () => {
      env(undefined, false);
      document.execCommand = vi.fn(() => true);
      render(<ConnectRestaurantPage />);
      await issueCode();
      await copy();
      expect(document.execCommand).toHaveBeenCalledWith('copy');
      expect(screen.getByRole('button', { name: /Kopirano/ })).toBeTruthy();
    });

    it('reports failure honestly and selects the code so Ctrl+C works', async () => {
      env(undefined, false);
      document.execCommand = vi.fn(() => false);
      render(<ConnectRestaurantPage />);
      await issueCode();
      await copy();
      expect(screen.queryByRole('button', { name: /Kopirano/ })).toBeNull();
      expect(screen.getByText(/Kopiranje nije uspelo/)).toBeTruthy();
      expect(window.getSelection()?.toString()).toBe('K7QM 3XPA');
    });
  });

  it('moves on to the devices only when the cloud lists the redeemed gateway', async () => {
    const { rerender } = render(<ConnectRestaurantPage />);
    await issueCode();
    expect(screen.getByTestId('pairing-code')).toBeTruthy();

    devices = devicesWith({
      gateway: { ...devicesWith().gateway!, status: 'linked', lastSeenAt: null },
    });
    rerender(<ConnectRestaurantPage />);

    expect(screen.queryByTestId('pairing-code')).toBeNull();
    const row = screen.getByTestId('gateway-row');
    // Redemption alone is not proof the gateway runs: "Povezan", not "Na mreži".
    expect(within(row).getByText('Povezan')).toBeTruthy();
    expect(within(row).queryByText('Na mreži')).toBeNull();
  });

  it('offers a new code when the cloud reports the code expired', async () => {
    const { rerender } = render(<ConnectRestaurantPage />);
    await issueCode();
    status = statusWith({ expired: true });
    rerender(<ConnectRestaurantPage />);

    expect(screen.getByText('Kod je istekao.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Novi kod/ })).toBeTruthy();
  });

  it('shows nothing actionable without settings.manage', () => {
    canManage = false;
    render(<ConnectRestaurantPage />);
    expect(screen.queryByRole('button', { name: /Napravi kod/ })).toBeNull();
    expect(screen.getByText(/dozvola za upravljanje postavkama/)).toBeTruthy();
  });

  describe('which gateway answers to the code', () => {
    const cands = (n: number, picked: string | null = null): GatewayCandidates => ({
      located: true,
      picked,
      candidates: Array.from({ length: n }, (_, i) => ({
        hostname: `gw-${i + 1}`,
        announceId: `announce-${i + 1}`.padEnd(16, '0'),
        fingerprint: ['H4B5', 'Q9RW'][i],
      })),
    });
    // Errors are built by the real api client from a failed response, so the shape the page reads
    // (`status`) cannot drift from what production throws.
    const err = async (message: string, status: number) => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: false, status, json: async () => ({ message }) })
      );
      try {
        return await apiClient.get('/onboarding/locate/select');
      } catch (e) {
        return e as Error;
      } finally {
        vi.unstubAllGlobals();
      }
    };
    // A network failure has no HTTP status at all (fetch rejects with a TypeError).
    const networkError = () => new TypeError('Failed to fetch');
    const tick = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });

    it('the owner sees candidates from elsewhere: the page asks the candidates route with its own code', async () => {
      // The cloud answers with what the device at the restaurant was offered; nothing in the
      // request depends on where the owner's browser is.
      locate.mockResolvedValue(cands(2));
      render(<ConnectRestaurantPage />);
      await issueCode();

      expect(locate).toHaveBeenCalledWith('K7QM3XPA');
      expect(screen.getByText('H4B5')).toBeTruthy();
      expect(screen.getByText('Q9RW')).toBeTruthy();
      expect(screen.getByText(/Oznaka mora da se poklapa/)).toBeTruthy();
    });

    it('lists several gateways with their fingerprints and records the pick', async () => {
      locate.mockResolvedValue(cands(2));
      render(<ConnectRestaurantPage />);
      await issueCode();

      expect(select).not.toHaveBeenCalled();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /gw-2/ }));
      });
      expect(select).toHaveBeenCalledWith({
        code: 'K7QM3XPA',
        announceId: 'announce-2'.padEnd(16, '0'),
      });
    });

    it('needs no choice for a single gateway: it is recorded without asking', async () => {
      locate.mockResolvedValue(cands(1));
      render(<ConnectRestaurantPage />);
      await issueCode();

      expect(select).toHaveBeenCalledTimes(1);
      expect(select).toHaveBeenCalledWith({
        code: 'K7QM3XPA',
        announceId: 'announce-1'.padEnd(16, '0'),
      });
      expect(screen.queryByRole('button', { name: /gw-1/ })).toBeNull();
    });

    it('shows the cloud refusal when the first pick is already final', async () => {
      locate.mockResolvedValue(cands(2));
      select.mockRejectedValue(
        await err(
          'Gateway je za ovaj kod već izabran. Napravite novi kod ako ste izabrali pogrešan.',
          409
        )
      );
      render(<ConnectRestaurantPage />);
      await issueCode();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /gw-1/ }));
      });
      expect(screen.getByRole('alert').textContent).toContain(
        'Gateway je za ovaj kod već izabran.'
      );
    });

    describe('when the automatic pick of a single gateway fails', () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it('a 429 then success picks the candidate', async () => {
        locate.mockResolvedValue(cands(1));
        select
          .mockRejectedValueOnce(await err('Previše zahteva.', 429))
          .mockResolvedValue({ ok: true });
        render(<ConnectRestaurantPage />);
        await issueCode();
        expect(select).toHaveBeenCalledTimes(1);
        // Not final: no error is shown, the next round asks again.
        expect(screen.queryByRole('alert')).toBeNull();

        await tick(3000);
        expect(select).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole('button', { name: /gw-1/ })).toBeNull();

        // Picked: the polling stops.
        await tick(9000);
        expect(select).toHaveBeenCalledTimes(2);
      });

      it('a 409 stops retrying and shows the message', async () => {
        locate.mockResolvedValue(cands(1));
        select.mockRejectedValue(
          await err(
            'Gateway je za ovaj kod već izabran. Napravite novi kod ako ste izabrali pogrešan.',
            409
          )
        );
        render(<ConnectRestaurantPage />);
        await issueCode();
        await tick(9000);

        expect(select).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('alert').textContent).toContain(
          'Gateway je za ovaj kod već izabran.'
        );
      });

      it('a 503 is retried and a 404 is final', async () => {
        locate.mockResolvedValue(cands(1));
        select
          .mockRejectedValueOnce(await err('Nedostupno.', 503))
          .mockRejectedValue(await err('Kod ili objava nisu pronađeni.', 404));
        render(<ConnectRestaurantPage />);
        await issueCode();
        await tick(9000);
        expect(select).toHaveBeenCalledTimes(2);
        expect(screen.getByRole('alert').textContent).toContain('Kod ili objava nisu pronađeni.');
      });

      it('the single candidate is offered as a button after a failure', async () => {
        locate.mockResolvedValue(cands(1));
        select.mockRejectedValueOnce(networkError()).mockResolvedValue({ ok: true });
        render(<ConnectRestaurantPage />);
        await issueCode();

        const button = screen.getByRole('button', { name: /gw-1/ });
        expect(screen.getByText('H4B5')).toBeTruthy();
        await act(async () => {
          fireEvent.click(button);
        });
        expect(select).toHaveBeenLastCalledWith({
          code: 'K7QM3XPA',
          announceId: 'announce-1'.padEnd(16, '0'),
        });
      });
    });

    it('says honestly that the gateway was found but not confirmed when no candidate is visible', async () => {
      locate.mockResolvedValue({ located: true, picked: null, candidates: [] });
      render(<ConnectRestaurantPage />);
      await issueCode();

      expect(
        screen.getByText(
          'Gateway je pronađen, ali još nije potvrđen. Napravite novi kod ako se ovo ne promeni.'
        )
      ).toBeTruthy();
      expect(screen.queryByText(/Čekam da gateway iskoristi kod/)).toBeNull();
    });

    it('keeps the plain waiting line while nothing has been located', async () => {
      render(<ConnectRestaurantPage />);
      await issueCode();
      expect(screen.getByText(/Čekam da gateway iskoristi kod/)).toBeTruthy();
    });
  });

  describe('Uređaji', () => {
    it('issues a till code bound to the gateway of this location', async () => {
      devices = devicesWith();
      await openDevices();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Dodaj kasu/ }));
      });
      expect(issueTerminal).toHaveBeenCalledWith({
        deviceType: 'pos',
        locationId: 'loc-2',
        gatewayDeviceId: 'gw-1',
      });
      expect(screen.getByTestId('terminal-code-pos').textContent).toBe('H4B5 WQ9R');
      expect(screen.getByRole('button', { name: /Novi kod/ })).toBeTruthy();
    });

    it('asks which station a kitchen screen is for before issuing its code', async () => {
      devices = devicesWith();
      await openDevices();
      const pick = screen.getByLabelText('Za koju stanicu?') as HTMLSelectElement;
      await act(async () => {
        fireEvent.change(pick, { target: { value: 'st-2' } });
      });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Dodaj kuhinjski ekran/ }));
      });
      expect(issueTerminal).toHaveBeenCalledWith({
        deviceType: 'kds',
        locationId: 'loc-2',
        gatewayDeviceId: 'gw-1',
        kitchenStationId: 'st-2',
      });
    });

    it('a terminal goes to Na mreži only after being seen after the claim', async () => {
      devices = devicesWith({
        terminals: [
          terminal({ id: 'a', name: 'Čeka', status: 'waiting' }),
          terminal({ id: 'b', name: 'Tek povezana', status: 'linked' }),
          terminal({ id: 'c', name: 'Javlja se', status: 'online', lastSeenAt: minutesAgo(0) }),
        ],
      });
      await openDevices();
      const rows = screen.getAllByTestId('device-row');
      expect(within(rows[0]).getByText('Čeka kod')).toBeTruthy();
      expect(within(rows[1]).getByText('Povezan')).toBeTruthy();
      expect(within(rows[1]).queryByText('Na mreži')).toBeNull();
      expect(within(rows[2]).getByText('Na mreži')).toBeTruthy();
    });

    it('Van mreže shows minutes since last seen', async () => {
      devices = devicesWith({
        terminals: [terminal({ status: 'offline', lastSeenAt: minutesAgo(7.4) })],
      });
      await openDevices();
      expect(screen.getByText('Van mreže (poslednji put pre 7 min)')).toBeTruthy();
    });

    it('legacy devices are shown as a count', async () => {
      devices = devicesWith({ legacyTerminalCount: 3 });
      await openDevices();
      expect(
        screen.getByText('Ranije upisani uređaji: 3. Povežite ih ponovo novim kodom.')
      ).toBeTruthy();
    });

    it('says nothing about legacy devices when there are none', async () => {
      devices = devicesWith();
      await openDevices();
      expect(screen.queryByText(/Ranije upisani uređaji/)).toBeNull();
    });

    it('lists a kitchen row the till could not use, with the status it has evidence for', async () => {
      devices = devicesWith({
        terminals: [terminal({ name: 'Kuhinjski ekran 1', deviceType: 'kds', status: 'linked' })],
      });
      await openDevices();
      const row = screen.getByTestId('device-row');
      expect(within(row).getByText('Povezan')).toBeTruthy();
      expect(within(row).getByRole('button', { name: /Ukloni uređaj/ })).toBeTruthy();
    });

    it('Ukloni uređaj asks first, then revokes that device', async () => {
      devices = devicesWith({ terminals: [terminal({ id: 'dev-9' })] });
      await openDevices();
      fireEvent.click(screen.getByRole('button', { name: /Ukloni uređaj/ }));
      expect(screen.getByText('Uređaj će morati ponovo da se poveže novim kodom.')).toBeTruthy();
      expect(revoke).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Potvrdi' }));
      });
      expect(revoke).toHaveBeenCalledWith('dev-9');
    });

    it('Otkaži leaves the device alone', async () => {
      devices = devicesWith({ terminals: [terminal({ id: 'dev-9' })] });
      await openDevices();
      fireEvent.click(screen.getByRole('button', { name: /Ukloni uređaj/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Otkaži' }));
      expect(revoke).not.toHaveBeenCalled();
      expect(screen.queryByText(/morati ponovo da se poveže/)).toBeNull();
    });

    it('Zameni gateway asks for confirmation', async () => {
      devices = devicesWith();
      await openDevices();
      fireEvent.click(screen.getByRole('button', { name: /Zameni gateway/ }));
      expect(
        screen.getByText(
          'Stari gateway prestaje da radi. Neposlati računi na njemu ostaju sačuvani i šalju se kad se ponovo poveže sa ovim lokalom.'
        )
      ).toBeTruthy();
      expect(revoke).not.toHaveBeenCalled();
      expect(replaceGateway).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Potvrdi' }));
      });
      // Every active gateway of the location goes, not only the one shown (the cloud decides
      // which from the gateway's own row); a plain per-device revoke is not used for this.
      expect(replaceGateway).toHaveBeenCalledWith('gw-1');
      expect(revoke).not.toHaveBeenCalled();
      // A new gateway code is issued for the same location right away.
      expect(issueGateway).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        locationId: 'loc-2',
        deviceType: 'site_gateway',
      });
      expect(screen.getByTestId('pairing-code').textContent).toBe('K7QM 3XPA');
    });

    it('"Ako se uređaj ne poveže sam" shows the heartbeat address as a link and a QR', async () => {
      devices = devicesWith();
      await openDevices();
      const panel = screen.getByText('Ako se uređaj ne poveže sam').closest('details')!;
      const link = within(panel).getByRole('link', { name: /192\.168\.1\.50:3100/ });
      expect(link.getAttribute('href')).toBe('http://192.168.1.50:3100');
      expect(within(panel).getByRole('img', { name: /QR/ })).toBeTruthy();
    });

    it('the fallback panel lists every address the gateway reported, with a QR for the first', async () => {
      devices = devicesWith();
      devices.gateway!.lanUrls = ['http://192.168.1.50:3100', 'http://10.8.0.2:3100'];
      await openDevices();
      const panel = screen.getByText('Ako se uređaj ne poveže sam').closest('details')!;
      const links = within(panel).getAllByRole('link');
      expect(links.map((l) => l.getAttribute('href'))).toEqual([
        'http://192.168.1.50:3100',
        'http://10.8.0.2:3100',
      ]);
      expect(within(panel).getAllByRole('img', { name: /QR/ })).toHaveLength(1);
    });

    it('the fallback panel says a 6-digit device cannot follow an address change', async () => {
      devices = devicesWith();
      await openDevices();
      const panel = screen.getByText('Ako se uređaj ne poveže sam').closest('details')!;
      expect(
        within(panel).getByText(
          'Uređaji dodati šestocifrenim kodom sa kase ne prate sami promenu adrese gateway-a: posle promene im unesite novi kod. Zato gateway-u u ruteru dodelite stalnu adresu (DHCP rezervacija).'
        )
      ).toBeTruthy();
    });

    it('a failed poll never leaves a green Na mreži on the page', async () => {
      devices = devicesWith({
        terminals: [terminal({ status: 'online', lastSeenAt: minutesAgo(0) })],
      });
      devicesError = true;
      await openDevices();
      expect(screen.getByText(/Veza sa oblakom je prekinuta/)).toBeTruthy();
      // The last answer is still shown, but not as a confirmed, green state.
      const row = screen.getByTestId('device-row');
      expect(within(row).getByText('Na mreži').className).not.toMatch(/emerald/);
      expect(
        (screen.getByRole('button', { name: /Dodaj kasu/ }) as HTMLButtonElement).disabled
      ).toBe(true);
    });

    it('an answer older than 15 seconds counts as stale too', async () => {
      devices = devicesWith();
      devicesUpdatedAt = Date.now() - 30_000;
      await openDevices();
      expect(screen.getByText(/Veza sa oblakom je prekinuta/)).toBeTruthy();
    });

    it('a stale list gives the stale reason, not an offline gateway', async () => {
      devices = devicesWith();
      devicesError = true;
      await openDevices();
      expect(screen.getAllByText('Nema veze sa oblakom. Status nije ažuran.')).toHaveLength(2);
      expect(screen.queryByText('Dostupno kad je gateway na mreži.')).toBeNull();
    });

    it('a fresh answer shows no warning and a green Na mreži', async () => {
      devices = devicesWith({
        terminals: [terminal({ status: 'online', lastSeenAt: minutesAgo(0) })],
      });
      devicesUpdatedAt = Date.now();
      await openDevices();
      expect(screen.queryByText(/Veza sa oblakom je prekinuta/)).toBeNull();
      expect(within(screen.getByTestId('device-row')).getByText('Na mreži').className).toMatch(
        /emerald/
      );
    });

    it('says why the add buttons are disabled until the gateway is Na mreži', async () => {
      devices = devicesWith({
        gateway: { ...devicesWith().gateway!, status: 'linked', lastSeenAt: null },
      });
      await openDevices();
      expect(screen.getAllByText('Dostupno kad je gateway na mreži.')).toHaveLength(2);
      expect(
        (screen.getByRole('button', { name: /Dodaj kasu/ }) as HTMLButtonElement).disabled
      ).toBe(true);
    });

    it('never prints a raw id in the normal view', async () => {
      devices = devicesWith({ terminals: [terminal({ id: 'dev-secret-id' })] });
      await openDevices();
      expect(document.body.textContent).not.toMatch(/dev-secret-id|gw-1/);
    });
  });

  // The wizard steps are one page component, so the shipped copy is checked at its source: a step
  // the test never reaches (empty locations, a quiet gateway) cannot hide an ijekavian word.
  it('connect page copy is ekavian', () => {
    const source = readFileSync(join(__dirname, '..', 'page.tsx'), 'utf8');
    expect(source).not.toMatch(/Provjer|ovdje|iskorišten/);
    expect(source).toContain('pa se vratite ovde');
    expect(source).toContain('Kod je istekao.');
    expect(source).toContain('Ako se uređaj ne poveže sam');
  });
});
