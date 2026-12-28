import { describe, it, expect, beforeEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CLOCK_SKEW_TOLERANCE_MS,
  MAX_SNAPSHOT_AGE_MS,
  __setSnapshotStorage,
  flushSnapshots,
  isSnapshotExpired,
  readSnapshot,
  writeSnapshot,
} from './snapshotCache';
import { MemoryDurableStore } from './durableStore';
import { setLicenceLock } from '../licence/licenceLock';
import { CommitGate, runResource, type ResourceSink } from './resourceRun';
import { describeFreshness, formatStamp } from './freshness';

const NOW = new Date('2026-12-22T12:00:00.000+01:00').getTime();
const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  __setSnapshotStorage(new MemoryDurableStore());
  setLicenceLock(null);
});

describe('istek keša (MAX_SNAPSHOT_AGE_MS)', () => {
  it('snimak na granici se još prikazuje, stariji ne', () => {
    writeSnapshot('a', 1, NOW - MAX_SNAPSHOT_AGE_MS);
    writeSnapshot('b', 2, NOW - MAX_SNAPSHOT_AGE_MS - 1);
    expect(readSnapshot('a', NOW)?.data).toBe(1);
    expect(readSnapshot('b', NOW)).toBeNull();
    expect(isSnapshotExpired('b', NOW)).toBe(true);
    expect(isSnapshotExpired('a', NOW)).toBe(false);
    expect(isSnapshotExpired('nema', NOW)).toBe(false);
  });

  it('sat unazad: snimak iz budućnosti preko tolerancije je istekao, u toleranciji nije', () => {
    writeSnapshot('ok', 1, NOW + CLOCK_SKEW_TOLERANCE_MS);
    writeSnapshot('bad', 2, NOW + CLOCK_SKEW_TOLERANCE_MS + 1);
    expect(readSnapshot('ok', NOW)?.data).toBe(1);
    expect(readSnapshot('bad', NOW)).toBeNull();
    expect(isSnapshotExpired('bad', NOW)).toBe(true);
    expect(isSnapshotExpired('ok', NOW)).toBe(false);
  });

  it('prestar snimak se ne upisuje na disk', async () => {
    const store = new MemoryDurableStore();
    __setSnapshotStorage(store);
    writeSnapshot('old', 'x', Date.now() - 8 * DAY);
    writeSnapshot('fresh', 'y', Date.now());
    await flushSnapshots();
    const raw = (await store.read('snapshots.v1')) ?? '';
    expect(raw).toContain('fresh');
    expect(raw).not.toContain('"old"');
  });
});

function sink() {
  const s = {
    data: 'staro' as string | null,
    at: 1 as number | null,
    error: null as string | null,
  };
  const out: ResourceSink<string> = {
    setData: (v) => (s.data = v),
    setLastUpdatedAt: (v) => (s.at = v),
    setError: (v) => (s.error = v),
    setOffline: () => {},
    setLoading: () => {},
    setRefreshing: () => {},
  };
  return { s, out };
}

describe('runResource sa prestarim snimkom', () => {
  it('neuspeh učitavanja ne ostavlja prestar snimak na ekranu i javlja da treba veza', async () => {
    writeSnapshot('k', 'staro', NOW - 8 * DAY);
    const { s, out } = sink();
    const gate = new CommitGate();
    await runResource<string>({
      key: 'k',
      mode: 'refresh',
      gate,
      sink: out,
      errorMessage: 'greška',
      now: () => NOW,
      load: () => Promise.reject({ code: 'ERR_NETWORK' }),
    });
    expect(s.data).toBeNull();
    expect(s.at).toBeNull();
    expect(s.error).toBe('Podaci su prestari, potrebna je veza.');
  });
});

describe('runResource: puna blokada i prestar keš', () => {
  const fail = () => Promise.reject({ code: 'ERR_NETWORK' });
  const go = async () => {
    const { s, out } = sink();
    await runResource<string>({
      key: 'k',
      mode: 'refresh',
      gate: new CommitGate(),
      sink: out,
      errorMessage: 'greška',
      now: () => NOW,
      load: fail,
    });
    return s;
  };

  it('puna blokada + prestar keš: poruka je o blokadi, ne o starosti, i ekran je prazan', async () => {
    writeSnapshot('k', 'staro', NOW - 8 * DAY);
    setLicenceLock('licence_blocked');
    const s = await go();
    expect(s.error).toBe('Pristup je zaključan.');
    expect(s.data).toBeNull();
    expect(s.at).toBeNull();
  });

  it('402 licence_blocked bez globalne blokade: svež keš se ne prikazuje, stari ne dobija poruku o starosti', async () => {
    const blocked = {
      isAxiosError: true,
      response: { status: 402, data: { statusCode: 402, message: 'x', code: 'licence_blocked' } },
    };
    for (const at of [NOW - 1000, NOW - 8 * DAY]) {
      writeSnapshot('k', 'keš', at);
      const { s, out } = sink();
      await runResource<string>({
        key: 'k',
        mode: 'refresh',
        gate: new CommitGate(),
        sink: out,
        errorMessage: 'greška',
        now: () => NOW,
        load: () => Promise.reject(blocked),
      });
      expect(s.data).toBeNull();
      expect(s.at).toBeNull();
      expect(s.error).toBe('Pristup je zaključan.');
    }
  });

  it('puna blokada + svež keš: keš se ne prikazuje', async () => {
    writeSnapshot('k', 'sveže', NOW - 1000);
    setLicenceLock('licence_blocked');
    const s = await go();
    expect(s.data).toBeNull();
    expect(s.at).toBeNull();
  });

  it('istekla licenca (samo čitanje) + prestar keš: i dalje "prestari"', async () => {
    writeSnapshot('k', 'staro', NOW - 8 * DAY);
    setLicenceLock('subscription_expired');
    const s = await go();
    expect(s.error).toBe('Podaci su prestari, potrebna je veza.');
  });

  it('sat unazad: keš iz budućnosti preko tolerancije se ne prikazuje', async () => {
    writeSnapshot('k', 'iz budućnosti', NOW + CLOCK_SKEW_TOLERANCE_MS + 1);
    const s = await go();
    expect(s.data).toBeNull();
    expect(s.error).toBe('Podaci su prestari, potrebna je veza.');
  });
});

describe('oznaka starosti', () => {
  it('podaci iz ranijeg dana nose datum, ne samo sat', () => {
    const f = describeFreshness({ lastUpdatedAt: NOW - 2 * DAY, now: NOW, offline: true });
    expect(f.state).toBe('offline');
    expect(f.label).toMatch(/^Podaci od 20\.12\. \d\d:\d\d$/);
  });

  it('sat unazad: nikad datum iz budućnosti ni negativna starost, i dalje nije "uživo" za keš', () => {
    // 23:59 uređaja, snimak "iz budućnosti" 00:02 sutradan: bez stezanja bi dobio datum.
    const late = new Date('2026-12-22T23:59:00.000+01:00').getTime();
    const future = late + 3 * 60 * 1000;
    expect(formatStamp(future, late)).toMatch(/^\d\d:\d\d$/);
    const f = describeFreshness({ lastUpdatedAt: future, now: late, offline: true });
    expect(f.state).toBe('offline');
    expect(f.label).toMatch(/^Podaci od \d\d:\d\d$/);
    expect(`${f.label} ${f.detail}`).not.toMatch(/-\d/);
  });

  it('keširani podaci (offline) nikad ne dobijaju stanje "live"', () => {
    for (const lastUpdatedAt of [NOW, NOW - 1000, NOW + DAY]) {
      expect(describeFreshness({ lastUpdatedAt, now: NOW, offline: true }).state).toBe('offline');
    }
  });
});

describe('ekrani', () => {
  it('svaki ekran sa useResource prikazuje DataFreshnessBar', () => {
    const dir = join(__dirname, '..', 'screens');
    const files = readdirSync(dir).filter(
      (f) => f.endsWith('Screen.tsx') && f !== 'LicenseScreen.tsx'
    );
    const using = files.filter((f) => /useResource</.test(readFileSync(join(dir, f), 'utf8')));
    expect(using.length).toBeGreaterThanOrEqual(8);
    for (const f of using) {
      expect(readFileSync(join(dir, f), 'utf8'), f).toContain('<DataFreshnessBar');
    }
  });
});
