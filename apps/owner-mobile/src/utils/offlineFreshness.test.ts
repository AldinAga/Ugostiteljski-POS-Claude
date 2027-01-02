import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  CLOCK_SKEW_TOLERANCE_MS,
  MAX_SNAPSHOT_AGE_MS,
  __setSnapshotStorage,
  flushSnapshots,
  hydrateSnapshots,
  isSnapshotExpired,
  readSnapshot,
  writeSnapshot,
} from './snapshotCache';
import { MemoryDurableStore } from './durableStore';
import { setLicenceLock } from '../licence/licenceLock';
import { CommitGate, runResource, type ResourceSink } from './resourceRun';
import {
  DEFAULT_STALE_AFTER_MS,
  describeFreshness,
  formatClock,
  formatStamp,
  freshnessAccessibilityLabel,
} from './freshness';

/**
 * Rupe iz #338: svaka tvrdnja ovde je proverena brisanjem ili izmenom odgovarajuće linije u
 * snapshotCache.ts / resourceRun.ts / freshness.ts (test mora da padne).
 */

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-22T12:00:00.000+01:00').getTime();
const at = (y: number, mo: number, d: number, h = 0, mi = 0) =>
  // Belgrade wall clock; +02:00 from the last Sunday of March (2026-03-29) to October.
  Date.UTC(
    y,
    mo - 1,
    d,
    h - ((mo >= 4 && mo <= 9) || (y === 2026 && mo === 3 && d >= 29) ? 2 : 1),
    mi
  );

beforeEach(() => {
  // Persistence checks age against Date.now(); leave its coalescing timer running.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  __setSnapshotStorage(new MemoryDurableStore());
  setLicenceLock(null);
});

afterEach(() => {
  vi.useRealTimers();
});

function sink() {
  const s = {
    data: 'staro' as string | null,
    at: 1 as number | null,
    error: null as string | null,
    offline: null as boolean | null,
  };
  const out: ResourceSink<string> = {
    setData: (v) => (s.data = v),
    setLastUpdatedAt: (v) => (s.at = v),
    setError: (v) => (s.error = v),
    setOffline: (v) => (s.offline = v),
    setLoading: () => {},
    setRefreshing: () => {},
  };
  return { s, out };
}

async function fail(err: unknown, key = 'k') {
  const { s, out } = sink();
  await runResource<string>({
    key,
    mode: 'refresh',
    gate: new CommitGate(),
    sink: out,
    errorMessage: 'greška ekrana',
    now: () => NOW,
    load: () => Promise.reject(err),
  });
  return s;
}

describe('snimak na disku i istek', () => {
  it('granice su 7 dana i 5 minuta', () => {
    expect(MAX_SNAPSHOT_AGE_MS).toBe(604_800_000);
    expect(CLOCK_SKEW_TOLERANCE_MS).toBe(300_000);
  });

  it('snimak vraćen sa diska posle hladnog starta takođe ističe posle 7 dana', async () => {
    const store = new MemoryDurableStore();
    __setSnapshotStorage(store);
    writeSnapshot('k', 'x', NOW);
    await flushSnapshots();
    __setSnapshotStorage(store);
    expect((await hydrateSnapshots()).restored).toBe(1);
    expect(readSnapshot('k', NOW + MAX_SNAPSHOT_AGE_MS)?.data).toBe('x');
    expect(readSnapshot('k', NOW + MAX_SNAPSHOT_AGE_MS + 1)).toBeNull();
    expect(isSnapshotExpired('k', NOW + MAX_SNAPSHOT_AGE_MS + 1)).toBe(true);
  });

  it('istekao snimak sa diska se ne prikazuje nego ekran dobija poruku da treba veza', async () => {
    const store = new MemoryDurableStore();
    await store.write(
      'snapshots.v1',
      JSON.stringify({ version: 1, entries: [['k', { data: 'staro', fetchedAt: NOW - 8 * DAY }]] })
    );
    __setSnapshotStorage(store);
    await hydrateSnapshots();
    const s = await fail({ code: 'ERR_NETWORK' });
    expect(s.data).toBeNull();
    expect(s.error).toBe('Podaci su prestari, potrebna je veza.');
  });

  it('kad su svi snimci istekli, blob se briše sa diska umesto da ostane prazan', async () => {
    const store = new MemoryDurableStore();
    await store.write('snapshots.v1', JSON.stringify({ version: 1, entries: [] }));
    __setSnapshotStorage(store);
    writeSnapshot('old', 'x', Date.now() - 8 * DAY);
    await flushSnapshots();
    expect(await store.read('snapshots.v1')).toBeNull();
  });

  it('snimak iz budućnosti preko tolerancije se ne upisuje na disk', async () => {
    const store = new MemoryDurableStore();
    __setSnapshotStorage(store);
    writeSnapshot('future', 'x', Date.now() + CLOCK_SKEW_TOLERANCE_MS + 60_000);
    writeSnapshot('ok', 'y', Date.now());
    await flushSnapshots();
    const raw = (await store.read('snapshots.v1')) ?? '';
    expect(raw).toContain('"ok"');
    expect(raw).not.toContain('"future"');
  });

  it('nevažeći timestamp (NaN, Infinity) nikad ne važi kao svež snimak', () => {
    writeSnapshot('nan', 1, Number.NaN);
    writeSnapshot('inf', 2, Number.POSITIVE_INFINITY);
    expect(readSnapshot('nan', NOW)).toBeNull();
    expect(isSnapshotExpired('nan', NOW)).toBe(true);
    expect(readSnapshot('inf', NOW)).toBeNull();
  });

  it('oštećen fetchedAt na disku (string, null) se odbacuje pri učitavanju', async () => {
    const store = new MemoryDurableStore();
    await store.write(
      'snapshots.v1',
      JSON.stringify({
        version: 1,
        entries: [
          ['str', { data: 1, fetchedAt: String(NOW) }],
          ['nul', { data: 2, fetchedAt: null }],
          ['ok', { data: 3, fetchedAt: NOW }],
        ],
      })
    );
    __setSnapshotStorage(store);
    expect((await hydrateSnapshots()).restored).toBe(1);
    expect(readSnapshot('str', NOW)).toBeNull();
    expect(readSnapshot('nul', NOW)).toBeNull();
  });

  it('entries koji nije niz se ne učitava', async () => {
    const store = new MemoryDurableStore();
    await store.write(
      'snapshots.v1',
      JSON.stringify({ version: 1, entries: { k: { data: 1, fetchedAt: NOW } } })
    );
    __setSnapshotStorage(store);
    expect((await hydrateSnapshots()).restored).toBe(0);
  });
});

describe('runResource: poruke kad nema svežeg snimka', () => {
  it('5xx sa prestarim snimkom: poruka o starosti, ekran prazan, nije offline', async () => {
    writeSnapshot('k', 'staro', NOW - 8 * DAY);
    const s = await fail({ isAxiosError: true, response: { status: 500, data: {} } });
    expect(s.error).toBe('Podaci su prestari, potrebna je veza.');
    expect(s.data).toBeNull();
    expect(s.at).toBeNull();
    expect(s.offline).toBe(false);
  });

  it('prestar snimak + prekid veze: offline je true', async () => {
    writeSnapshot('k', 'staro', NOW - 8 * DAY);
    const s = await fail({ code: 'ERR_NETWORK' });
    expect(s.offline).toBe(true);
  });

  it('snimak star tačno 7 dana se i dalje prikazuje sa njegovim vremenom', async () => {
    writeSnapshot('k', 'granica', NOW - MAX_SNAPSHOT_AGE_MS);
    const s = await fail({ code: 'ERR_NETWORK' });
    expect(s.data).toBe('granica');
    expect(s.at).toBe(NOW - MAX_SNAPSHOT_AGE_MS);
    expect(s.error).toBeNull();
    expect(s.offline).toBe(true);
  });

  it('snimak 7 dana i 1 ms star se ne prikazuje', async () => {
    writeSnapshot('k', 'preko', NOW - MAX_SNAPSHOT_AGE_MS - 1);
    const s = await fail({ code: 'ERR_NETWORK' });
    expect(s.data).toBeNull();
    expect(s.error).toBe('Podaci su prestari, potrebna je veza.');
  });

  it('prekid veze bez ikakvog snimka', async () => {
    const s = await fail({ code: 'ERR_NETWORK' });
    expect(s.error).toBe('Nema internet konekcije i nema sačuvanih podataka.');
    expect(s.offline).toBe(true);
  });

  it('greška servera bez snimka daje poruku ekrana, a ne poruku o starosti', async () => {
    const s = await fail({ isAxiosError: true, response: { status: 500, data: {} } });
    expect(s.error).toBe('greška ekrana');
    expect(s.offline).toBe(false);
  });

  it('licenca (samo čitanje) bez snimka: nema sačuvanih podataka za ovaj prikaz', async () => {
    const s = await fail({
      isAxiosError: true,
      response: {
        status: 402,
        data: { statusCode: 402, message: 'x', code: 'subscription_expired', reason: 'expired' },
      },
    });
    expect(s.error).toBe('Nema sačuvanih podataka za ovaj prikaz.');
    expect(s.offline).toBe(false);
  });

  it('licenca (samo čitanje) sa svežim snimkom: snimak se prikazuje kao keš', async () => {
    writeSnapshot('k', 'keš', NOW - 1000);
    const s = await fail({
      isAxiosError: true,
      response: {
        status: 402,
        data: { statusCode: 402, message: 'x', code: 'subscription_expired', reason: 'expired' },
      },
    });
    expect(s.data).toBe('keš');
    expect(s.offline).toBe(true);
    expect(s.error).toBeNull();
  });

  it('uspeh upisuje snimak sa vremenom učitavanja, ne sa satom upisa', async () => {
    const { out } = sink();
    await runResource<string>({
      key: 'k',
      mode: 'initial',
      gate: new CommitGate(),
      sink: out,
      errorMessage: 'x',
      now: () => NOW - 3 * DAY,
      load: () => Promise.resolve('novo'),
    });
    expect(readSnapshot('k', NOW)?.fetchedAt).toBe(NOW - 3 * DAY);
  });
});

describe('describeFreshness: tekstovi i granice', () => {
  it('tačno na granici (5 min) je još uživo, 1 ms preko je "Podaci kasne"', () => {
    const edge = describeFreshness({
      lastUpdatedAt: NOW - DEFAULT_STALE_AFTER_MS,
      now: NOW,
      offline: false,
    });
    expect(edge.state).toBe('live');
    expect(edge.label).toBe('Ažurno');
    expect(edge.detail).toBe('Ažurirano: 11:55:00');
  });

  it('uživo: oznaka i detalj sa sekundama', () => {
    const r = describeFreshness({
      lastUpdatedAt: at(2026, 12, 22, 11, 59),
      now: NOW,
      offline: false,
    });
    expect(r).toEqual({ state: 'live', label: 'Ažurno', detail: 'Ažurirano: 11:59:00' });
  });

  it('"Podaci kasne" istog dana nosi samo sat', () => {
    const r = describeFreshness({
      lastUpdatedAt: at(2026, 12, 22, 9, 5),
      now: NOW,
      offline: false,
    });
    expect(r).toEqual({
      state: 'delayed',
      label: 'Podaci kasne',
      detail: 'Poslednja sinhronizacija: 09:05',
    });
  });

  it('bez ijednog uspešnog učitavanja (online): "Nema podataka"', () => {
    expect(describeFreshness({ lastUpdatedAt: null, now: NOW, offline: false })).toEqual({
      state: 'delayed',
      label: 'Nema podataka',
      detail: 'Još nije sinhronizovano',
    });
  });

  it('offline sa podacima: tačan tekst oznake i detalja', () => {
    expect(
      describeFreshness({ lastUpdatedAt: at(2026, 12, 22, 7, 3), now: NOW, offline: true })
    ).toEqual({
      state: 'offline',
      label: 'Podaci od 07:03',
      detail: 'Prikazani su poslednji učitani podaci, do sledećeg uspešnog osvežavanja.',
    });
  });

  it('zaključana licenca ne briše oznaku kad podaci postoje, i ne zavisi od offline zastavice', () => {
    const withData = describeFreshness({
      lastUpdatedAt: at(2026, 12, 22, 7, 3),
      now: NOW,
      offline: true,
      licenceLocked: true,
    });
    expect(withData.label).toBe('Podaci od 07:03');
    const noData = describeFreshness({
      lastUpdatedAt: null,
      now: NOW,
      offline: false,
      licenceLocked: true,
    });
    expect(noData).toEqual({
      state: 'offline',
      label: 'LICENCA ZAKLJUČANA',
      detail: 'Nema keširanih podataka',
    });
  });

  it('nevažeći timestamp ne puca i ne daje "Invalid Date"', () => {
    for (const bad of [Number.NaN, 'x' as unknown as number]) {
      const r = describeFreshness({ lastUpdatedAt: bad, now: NOW, offline: true });
      expect(r.state).toBe('offline');
      expect(r.label).toBe('Podaci od --:--');
    }
  });

  it('nevažeći timestamp nikad nije "uživo"', () => {
    const r = describeFreshness({ lastUpdatedAt: Number.NaN, now: NOW, offline: false });
    expect(r.state).not.toBe('live');
  });

  it('timestamp 0 (1970) je podatak sa datumom, ne "Nema podataka"', () => {
    const r = describeFreshness({ lastUpdatedAt: 0, now: NOW, offline: true });
    expect(r.label).toMatch(/^Podaci od 01\.01\. \d\d:\d\d$/);
  });

  it('tekst za čitač ekrana', () => {
    const f = describeFreshness({ lastUpdatedAt: null, now: NOW, offline: true });
    expect(freshnessAccessibilityLabel(f)).toBe(
      'Stanje podataka: OFFLINE PODACI. Nema keširanih podataka'
    );
  });
});

describe('formatStamp i formatClock', () => {
  it('jedna ponoć razlike: 23:59 juče nosi datum, 00:00 danas samo sat', () => {
    const now = at(2026, 12, 23, 0, 1);
    expect(formatStamp(at(2026, 12, 22, 23, 59), now)).toBe('22.12. 23:59');
    expect(formatStamp(at(2026, 12, 23, 0, 0), now)).toBe('00:00');
  });

  it('isti dan u mesecu, ali raniji mesec: nosi datum', () => {
    expect(formatStamp(at(2026, 11, 22, 10, 0), at(2026, 12, 22, 10, 0))).toBe('22.11. 10:00');
  });

  it('isti dan i mesec, ali prethodna godina: nosi datum', () => {
    expect(formatStamp(at(2025, 12, 22, 10, 0), at(2026, 12, 22, 12, 0))).toBe('22.12. 10:00');
  });

  it('prelazak godine: 31.12. uveče, gledano 1.1.', () => {
    expect(formatStamp(at(2026, 12, 31, 23, 50), at(2027, 1, 1, 0, 10))).toBe('31.12. 23:50');
  });

  it('jednocifreni dan i mesec dobijaju nulu', () => {
    expect(formatStamp(at(2026, 3, 5, 9, 7), at(2026, 3, 9, 9, 0))).toBe('05.03. 09:07');
  });

  it('prelazak na letnje računanje vremena ne pomera datum ni sat', () => {
    // Datum se računa po lokalnom kalendaru, ne deljenjem sa 24 h.
    expect(formatStamp(at(2026, 3, 28, 23, 30), at(2026, 3, 29, 12, 0))).toBe('28.03. 23:30');
    expect(formatStamp(at(2026, 3, 29, 12, 0), at(2026, 3, 29, 12, 0))).toBe('12:00');
  });

  it('nevažeći timestamp daje --:--', () => {
    expect(formatStamp(Number.NaN, NOW)).toBe('--:--');
  });

  it('formatClock prima broj, ISO string i Date', () => {
    const t = at(2026, 12, 22, 7, 8);
    expect(formatClock(t)).toBe('07:08:00');
    expect(formatClock(new Date(t))).toBe('07:08:00');
    expect(formatClock(new Date(t).toISOString())).toBe('07:08:00');
    expect(formatClock(Number.NaN)).toBe('--:--:--');
    expect(formatClock(new Date(Number.NaN))).toBe('--:--:--');
  });
});
