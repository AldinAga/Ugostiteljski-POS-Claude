import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/index.js';
import { createGateway } from '../core/gateway.js';
import { runMigrations } from '../database/migrate.js';
import { HardLockManager, startLockTimer } from './hard-lock.js';

const LOCKED = 'hard_lock_locked_at';
const UNLOCKED = 'hard_lock_last_unlocked_at';

type Licence = {
  state: 'VALID' | 'EXPIRED' | 'INVALID';
  revoked?: boolean;
  graceUntil: string | null;
  subscriptionStatus: string | null;
};
const VALID: Licence = { state: 'VALID', graceUntil: null, subscriptionStatus: null };
const EXPIRED: Licence = { state: 'EXPIRED', graceUntil: null, subscriptionStatus: null };

describe('hard lock: lockedAt is the last moment the till was known to be unlocked', () => {
  let dir: string;
  let file: string;
  let licence: Licence;
  let mono: number;
  let warnings: string[];
  let opened: Database.Database[];
  let apps: FastifyInstance[];

  const logger = () =>
    ({
      info: () => {},
      error: () => {},
      debug: () => {},
      warn: (ctx: unknown, msg?: string) => {
        warnings.push(String(msg ?? ctx));
      },
    }) as any;

  const open = () => {
    const db = new Database(file);
    // No journal file and no fsync per commit: nothing here tests crash durability, and with the
    // defaults the 240-tick test below needs 4-18 s (every tick is a committed write to a real file)
    // and timed out on a loaded CI runner (5 s default, CI run 51168837750).
    db.pragma('journal_mode = MEMORY');
    db.pragma('synchronous = OFF');
    runMigrations(db);
    opened.push(db);
    return db;
  };

  const row = (db: Database.Database, key: string) =>
    (
      db.prepare(`SELECT value FROM local_config WHERE key = ?`).get(key) as
        { value: string } | undefined
    )?.value;

  /** Wall clock and monotonic time move together, as they do when nobody touches the clock. */
  const advance = (ms: number) => {
    vi.setSystemTime(new Date(Date.now() + ms));
    mono += ms;
  };
  /** Somebody sets the wall clock; the monotonic time does not follow. */
  const setClock = (iso: string) => vi.setSystemTime(new Date(iso));

  const manager = (
    db: Database.Database | undefined,
    clock: Record<string, unknown> = {}
  ): { lock: HardLockManager; app: FastifyInstance } => {
    const lock = new HardLockManager(
      {} as Config,
      {
        licence: { evaluate: () => ({ activated: true, ...licence }) as any },
        clock: { isRollbackSuspected: () => false, getLastTrustedTime: () => null, ...clock },
        monotonicMs: () => mono,
        ...(db ? { db } : {}),
      },
      logger()
    );
    const app = createGateway({} as Config, logger());
    app.get('/state', async () => lock.getHardLockState());
    apps.push(app);
    return { lock, app };
  };

  const breakInserts = (db: Database.Database, key: string) =>
    db.exec(`CREATE TRIGGER refuse_${key} BEFORE INSERT ON local_config
             WHEN NEW.key = '${key}'
             BEGIN SELECT RAISE(ABORT, 'disk full'); END`);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hard-lock-'));
    file = join(dir, 'gateway.db');
    licence = { ...VALID };
    mono = 0;
    warnings = [];
    opened = [];
    apps = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    setClock('2026-12-01T10:00:00.000Z');
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const app of apps) await app.close();
    for (const db of opened) if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('while unlocked', () => {
    it('stores the moment, floored to the second so it is never later than the real one', async () => {
      const db = open();
      setClock('2026-12-01T10:00:00.700Z');
      await manager(db).lock.forceRefresh();
      expect(row(db, UNLOCKED)).toBe('2026-12-01T10:00:00.000Z');
    });

    it('writes at most every 30 s, and at once after a lock', async () => {
      const db = open();
      const { lock } = manager(db);
      await lock.forceRefresh();
      advance(10_000);
      await lock.forceRefresh();
      expect(row(db, UNLOCKED)).toBe('2026-12-01T10:00:00.000Z'); // throttled
      advance(20_000);
      await lock.forceRefresh();
      expect(row(db, UNLOCKED)).toBe('2026-12-01T10:00:30.000Z');

      licence = { ...EXPIRED };
      advance(1_000);
      await lock.forceRefresh();
      licence = { ...VALID };
      advance(1_000);
      await lock.forceRefresh(); // 2 s after the last write, but the lock ended: written now
      expect(row(db, UNLOCKED)).toBe('2026-12-01T10:00:32.000Z');
    });

    it('a clock set three days forward moves it by the elapsed time, not by three days', async () => {
      const db = open();
      const { lock } = manager(db);
      await lock.forceRefresh();
      setClock('2026-12-04T10:00:00.000Z');
      mono += 30_000; // thirty real seconds went by
      await lock.forceRefresh();
      const stored = Date.parse(row(db, UNLOCKED)!);
      expect(stored).toBeLessThanOrEqual(Date.parse('2026-12-01T10:00:00.000Z') + 30_000 + 60_000);
    });

    it('stays one minute ahead of the real elapsed time however many ticks a forward clock gets', async () => {
      const db = open();
      const { lock } = manager(db);
      await lock.forceRefresh(); // 10:00:00 real
      setClock('2026-12-04T10:00:00.000Z'); // wall clock jumps three days
      for (let tick = 1; tick <= 240; tick++) {
        mono += 30_000; // thirty real seconds each; two hours in all
        vi.setSystemTime(new Date(Date.parse('2026-12-04T10:00:00.000Z') + tick * 30_000));
        await lock.forceRefresh();
      }
      const real = Date.parse('2026-12-01T10:00:00.000Z') + 240 * 30_000;
      const stored = Date.parse(row(db, UNLOCKED)!);
      expect(stored).toBeLessThanOrEqual(real + 60_000);
      expect(stored).toBeGreaterThan(real); // it did follow the elapsed time
      // 240 real commits: still 4-6 s on a busy machine after the pragmas above, so the 5 s default
      // is too tight for this one test (the others stay on the default).
    }, 20_000);

    it('a clock that lags behind real time keeps it older, never newer', async () => {
      const db = open();
      const { lock } = manager(db);
      await lock.forceRefresh(); // 10:00:00
      // The machine slept eight hours: the wall clock followed, the monotonic clock did not.
      setClock('2026-12-01T18:00:00.000Z');
      mono += 30_000;
      await lock.forceRefresh();
      expect(Date.parse(row(db, UNLOCKED)!)).toBeLessThanOrEqual(
        Date.parse('2026-12-01T10:00:00.000Z') + 30_000 + 60_000
      );
    });

    it('a clock that lags for many ticks stays older, and never creeps ahead', async () => {
      const db = open();
      const { lock } = manager(db);
      await lock.forceRefresh(); // 10:00:00
      const wallAtSleep = Date.parse('2026-12-01T18:00:00.000Z'); // eight hours after a sleep
      for (let tick = 1; tick <= 40; tick++) {
        mono += 30_000;
        vi.setSystemTime(new Date(wallAtSleep + tick * 30_000));
        await lock.forceRefresh();
        expect(Date.parse(row(db, UNLOCKED)!)).toBeLessThanOrEqual(
          Date.parse('2026-12-01T10:00:00.000Z') + tick * 30_000 + 60_000
        );
      }
      // It did keep following the elapsed monotonic time, so it is not frozen at the sleep.
      expect(Date.parse(row(db, UNLOCKED)!)).toBeGreaterThan(
        Date.parse('2026-12-01T10:00:00.000Z') + 39 * 30_000
      );
    });

    it('follows a clock stepped forward within a minute each time (a correction, not a jump)', async () => {
      const db = open();
      const { lock } = manager(db);
      await lock.forceRefresh(); // 10:00:00
      // Each round: thirty real seconds, and the clock also stepped fifty seconds forward.
      for (const expected of ['2026-12-01T10:01:20.000Z', '2026-12-01T10:02:40.000Z']) {
        mono += 30_000;
        vi.setSystemTime(new Date(Date.now() + 80_000));
        await lock.forceRefresh();
        expect(row(db, UNLOCKED)).toBe(expected);
      }
    });

    it('follows an honest clock exactly', async () => {
      const db = open();
      const { lock } = manager(db);
      await lock.forceRefresh();
      advance(45_000);
      await lock.forceRefresh();
      expect(row(db, UNLOCKED)).toBe('2026-12-01T10:00:45.000Z');
    });

    it('is dated by the trusted clock, not the local one', async () => {
      const db = open();
      const { lock } = manager(db, {
        getTrustedNow: () => new Date('2026-12-01T12:00:00.000Z'),
      });
      await lock.forceRefresh();
      expect(row(db, UNLOCKED)).toBe('2026-12-01T12:00:00.000Z');
    });

    it('a database that cannot be written does not break the evaluation', async () => {
      const db = open();
      breakInserts(db, UNLOCKED);
      const state = await manager(db).lock.forceRefresh();
      expect(state.isLocked).toBe(false);
      expect(row(db, UNLOCKED)).toBeUndefined();
    });
  });

  describe('dating a lock', () => {
    it('is the last unlocked moment, however long nobody asked in between, and is served', async () => {
      const db = open();
      const { lock, app } = manager(db);
      await lock.forceRefresh(); // 10:00:00 unlocked
      licence = { ...EXPIRED };
      advance(15 * 60_000);
      const state = await lock.forceRefresh(); // first look at 10:15
      expect(state.isLocked).toBe(true);
      expect(state.lockedAt).toBe('2026-12-01T10:00:00.000Z');
      expect((await app.inject({ method: 'GET', url: '/state' })).json().lockedAt).toBe(
        '2026-12-01T10:00:00.000Z'
      );
    });

    it('survives a restart: unlocked at 10:00, nobody asks, the process starts again at 12:00 locked', async () => {
      const first = manager(open());
      await first.lock.forceRefresh();
      opened[0]!.close();

      licence = { ...EXPIRED };
      setClock('2026-12-01T12:00:00.000Z');
      mono = 0;
      const state = await manager(open()).lock.forceRefresh();
      expect(state.lockedAt).toBe('2026-12-01T10:00:00.000Z');

      // A bill adopted at 10:30 is NOT "opened before the lock". Compared as parsed dates, with
      // created_at taken as the end of its second.
      const createdAtEnd = Date.parse('2026-12-01T10:30:00Z') + 1000;
      expect(createdAtEnd < Date.parse(state.lockedAt!)).toBe(false);
      // A bill from 09:30 is.
      expect(Date.parse('2026-12-01T09:30:00Z') + 1000 < Date.parse(state.lockedAt!)).toBe(true);
    });

    it('a fresh database that starts locked has nothing to date the lock: absent, nothing invented', async () => {
      licence = { ...EXPIRED };
      const db = open();
      const state = await manager(db).lock.forceRefresh();
      expect(state.isLocked).toBe(true);
      expect(state.lockedAt).toBeUndefined();
      expect(row(db, LOCKED)).toBeUndefined();
      expect(row(db, UNLOCKED)).toBeUndefined();
    });

    it('is not moved while locked: the last-unlocked time stops updating', async () => {
      const db = open();
      const { lock } = manager(db);
      await lock.forceRefresh();
      licence = { ...EXPIRED };
      for (let i = 0; i < 4; i++) {
        advance(60_000);
        expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T10:00:00.000Z');
      }
      expect(row(db, UNLOCKED)).toBe('2026-12-01T10:00:00.000Z');
    });

    it('a database that fails from 10:15 to 12:00 still dates it from the stored 10:00', async () => {
      const db = open();
      const { lock } = manager(db);
      await lock.forceRefresh();
      licence = { ...EXPIRED };
      breakInserts(db, LOCKED);
      advance(15 * 60_000);
      expect((await lock.forceRefresh()).lockedAt).toBeUndefined(); // cannot be stored yet

      advance(105 * 60_000); // 12:00
      db.exec(`DROP TRIGGER refuse_${LOCKED}`);
      expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T10:00:00.000Z');
      expect(row(db, LOCKED)).toBe('2026-12-01T10:00:00.000Z');
    });

    it('a plain licence expiry earlier than that is used instead', async () => {
      const { lock } = manager(open());
      await lock.forceRefresh(); // 10:00 unlocked (the gateway believed so)
      licence = {
        ...EXPIRED,
        subscriptionStatus: 'active',
        graceUntil: '2026-12-01T09:00:00.000Z',
      };
      advance(60_000);
      expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T09:00:00.000Z');
    });

    it.each(['active', 'trial', 'past_due'])(
      'a plain licence expiry under a %s subscription alone dates a lock when nothing else can',
      async (status) => {
        licence = {
          ...EXPIRED,
          subscriptionStatus: status,
          graceUntil: '2026-12-01T09:00:00.000Z',
        };
        const db = open();
        expect((await manager(db).lock.forceRefresh()).lockedAt).toBe('2026-12-01T09:00:00.000Z');
        expect(row(db, LOCKED)).toBe('2026-12-01T09:00:00.000Z');
      }
    );

    it.each([
      ['an absent subscription status', { subscriptionStatus: null }],
      ['a status this code does not know', { subscriptionStatus: 'paused' }],
      ['suspended', { subscriptionStatus: 'suspended' }],
      ['cancelled', { subscriptionStatus: 'cancelled' }],
      ['an invalid licence', { state: 'INVALID' as const }],
      ['a revoked installation', { revoked: true }],
      ['an expiry still to come', { graceUntil: '2026-12-01T18:00:00.000Z' }],
      ['an expiry inside the clock slack', { graceUntil: '2026-12-01T10:00:30.000Z' }],
      ['a graceUntil that is not a strict ISO time', { graceUntil: '2026-12-01 09:00:00' }],
    ])('%s does not use graceUntil', async (_name, change) => {
      licence = {
        ...EXPIRED,
        subscriptionStatus: 'active',
        graceUntil: '2026-12-01T09:00:00.000Z',
        ...change,
      };
      const state = await manager(open()).lock.forceRefresh();
      expect(state.isLocked).toBe(true);
      expect(state.lockedAt).toBeUndefined();
    });

    it('a row stored by another process in between is kept (claim, not overwrite)', async () => {
      const real = open();
      await manager(real).lock.forceRefresh(); // last unlocked 10:00
      licence = { ...EXPIRED };
      let selects = 0;
      // The lockedAt read (the second SELECT of the evaluation) says "no row" although another
      // process has just stored 09:55.
      const racing = new Proxy(real, {
        get(target, prop) {
          if (prop === 'prepare') {
            return (sql: string) => {
              if (sql.startsWith('SELECT value') && ++selects === 2) {
                target
                  .prepare(`INSERT INTO local_config (key, value) VALUES (?, ?)`)
                  .run(LOCKED, '2026-12-01T09:55:00.000Z');
                return { get: () => undefined };
              }
              return target.prepare(sql);
            };
          }
          const v = (target as any)[prop];
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }) as Database.Database;
      advance(60_000);
      expect((await manager(racing).lock.forceRefresh()).lockedAt).toBe('2026-12-01T09:55:00.000Z');
    });

    it('without a database there is no lockedAt (it could not survive a restart)', async () => {
      const { lock } = manager(undefined);
      licence = { ...EXPIRED };
      const state = await lock.forceRefresh();
      expect(state.isLocked).toBe(true);
      expect(state.lockedAt).toBeUndefined();
    });

    it('a database that stops answering later does not keep serving the cached time', async () => {
      const db = open();
      const { lock } = manager(db);
      await lock.forceRefresh();
      licence = { ...EXPIRED };
      expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T10:00:00.000Z');

      db.exec('ALTER TABLE local_config RENAME TO local_config_gone');
      const state = await lock.forceRefresh();
      expect(state.isLocked).toBe(true);
      expect(state.lockedAt).toBeUndefined();
    });
  });

  describe('unlocking', () => {
    it('deletes lockedAt, keeps the last-unlocked time running, and the next lock starts from it', async () => {
      const db = open();
      const { lock } = manager(db);
      await lock.forceRefresh();
      licence = { ...EXPIRED };
      advance(60_000);
      await lock.forceRefresh();
      expect(row(db, LOCKED)).toBe('2026-12-01T10:00:00.000Z');

      licence = { ...VALID };
      advance(60_000); // 10:02
      const unlocked = await lock.forceRefresh();
      expect(unlocked.lockedAt).toBeUndefined();
      expect(row(db, LOCKED)).toBeUndefined();
      expect(row(db, UNLOCKED)).toBe('2026-12-01T10:02:00.000Z');

      licence = { ...EXPIRED };
      advance(8 * 60 * 60_000);
      expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T10:02:00.000Z');
    });

    it('the last-unlocked time never survives as the lockedAt of a till that is unlocked', async () => {
      const { lock } = manager(open());
      const state = await lock.forceRefresh();
      expect(state.isLocked).toBe(false);
      expect(state.lockedAt).toBeUndefined();
    });

    it('a delete that fails does not break the unlock, and the stale row never dates the next lock', async () => {
      const db = open();
      const { lock } = manager(db);
      await lock.forceRefresh();
      licence = { ...EXPIRED };
      advance(60_000);
      await lock.forceRefresh();
      expect(row(db, LOCKED)).toBe('2026-12-01T10:00:00.000Z');

      db.exec(`CREATE TRIGGER refuse_delete BEFORE DELETE ON local_config
               WHEN OLD.key = '${LOCKED}'
               BEGIN SELECT RAISE(ABORT, 'database is locked'); END`);
      licence = { ...VALID };
      advance(60_000); // 10:02
      const unlocked = await lock.forceRefresh();
      expect(unlocked.isLocked).toBe(false);
      expect(unlocked.lockedAt).toBeUndefined();
      expect(row(db, LOCKED)).toBe('2026-12-01T10:00:00.000Z'); // still there

      licence = { ...EXPIRED };
      advance(60_000);
      const stillBroken = await lock.forceRefresh();
      expect(stillBroken.isLocked).toBe(true);
      expect(stillBroken.lockedAt).toBeUndefined(); // the stale row is not used

      db.exec('DROP TRIGGER refuse_delete');
      expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T10:02:00.000Z');
    });

    it('a row later than the last unlocked time is capped by it', async () => {
      const db = open();
      const { lock } = manager(db);
      await lock.forceRefresh(); // last unlocked 10:00:00
      db.prepare(`INSERT INTO local_config (key, value) VALUES (?, ?)`).run(
        LOCKED,
        '2026-12-01T10:00:30.000Z'
      );
      licence = { ...EXPIRED };
      advance(60_000);
      expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T10:00:00.000Z');
    });

    it('a row older than the last unlocked time is stale and removed', async () => {
      const db = open();
      const { lock } = manager(db);
      await lock.forceRefresh(); // last unlocked 10:00
      db.prepare(`INSERT INTO local_config (key, value) VALUES (?, ?)`).run(
        LOCKED,
        '2026-11-01T08:00:00.000Z'
      );
      licence = { ...EXPIRED };
      advance(60_000);
      expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T10:00:00.000Z');
      expect(row(db, LOCKED)).toBe('2026-12-01T10:00:00.000Z');
    });
  });

  describe('a stored row that is not usable', () => {
    it.each([
      ['not a date'],
      [''],
      ['2026-13-45'],
      ['2026-02-31T09:00:00.000Z'],
      ['2026-12-01 09:00:00'], // SQLite style, no T and no Z
      ['2026-12-01T09:00:00+01:00'],
      ['2026-12-01T09:00:00'],
      ['2019-12-31T23:59:59.000Z'], // before 2020
      ['2026-12-01T10:02:00.000Z'], // in the future
    ])('%j is never handed out, as lockedAt or as the last unlocked time', async (garbage) => {
      for (const key of [LOCKED, UNLOCKED]) {
        const db = open();
        db.prepare(`DELETE FROM local_config WHERE key IN (?, ?)`).run(LOCKED, UNLOCKED);
        db.prepare(`INSERT INTO local_config (key, value) VALUES (?, ?)`).run(key, garbage);
        licence = { ...EXPIRED };
        const state = await manager(db).lock.forceRefresh();
        expect(state.isLocked).toBe(true);
        expect(state.lockedAt).toBeUndefined();
      }
    });

    it('half a minute ahead of the trusted clock is within the slack', async () => {
      const db = open();
      db.prepare(`INSERT INTO local_config (key, value) VALUES (?, ?)`).run(
        UNLOCKED,
        '2026-12-01T10:00:30.000Z'
      );
      licence = { ...EXPIRED };
      expect((await manager(db).lock.forceRefresh()).lockedAt).toBe('2026-12-01T10:00:30.000Z');
    });

    it('is reported once per appearance, not on every evaluation', async () => {
      const db = open();
      db.prepare(`INSERT INTO local_config (key, value) VALUES (?, ?)`).run(UNLOCKED, 'garbage');
      licence = { ...EXPIRED };
      const { lock } = manager(db);
      for (let i = 0; i < 4; i++) await lock.forceRefresh();
      expect(warnings.filter((w) => w.includes(UNLOCKED))).toHaveLength(1);

      // Unlocked (which rewrites the row) and then a new bad row: a new appearance.
      licence = { ...VALID };
      await lock.forceRefresh();
      db.prepare(`UPDATE local_config SET value = ? WHERE key = ?`).run('garbage 2', UNLOCKED);
      licence = { ...EXPIRED };
      await lock.forceRefresh();
      expect(warnings.filter((w) => w.includes(UNLOCKED))).toHaveLength(2);
    });
  });

  describe('the "Hard lock active" log line', () => {
    const active = () => warnings.filter((w) => w === 'Hard lock active');

    it('is written when the lock appears, not on every 30 s evaluation', async () => {
      licence = { ...EXPIRED };
      const { lock } = manager(open());
      for (let i = 0; i < 20; i++) {
        advance(30_000);
        await lock.forceRefresh();
      }
      expect(active()).toHaveLength(1); // ten minutes in, still the one line
      advance(30_000);
      await lock.forceRefresh();
      expect(active()).toHaveLength(2); // the ten minute reminder
    });

    it('is written again when the reason changes and when a new lock follows an unlock', async () => {
      licence = { ...EXPIRED };
      const { lock } = manager(open());
      await lock.forceRefresh();
      licence = { ...EXPIRED, subscriptionStatus: 'suspended' };
      advance(1_000);
      await lock.forceRefresh();
      expect(active()).toHaveLength(2);

      licence = { ...VALID };
      advance(1_000);
      await lock.forceRefresh();
      licence = { ...EXPIRED, subscriptionStatus: 'suspended' };
      advance(1_000);
      await lock.forceRefresh();
      expect(active()).toHaveLength(3);
    });
  });
});

describe('startLockTimer', () => {
  let db: Database.Database;
  let dir: string;
  let mono: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hard-lock-timer-'));
    db = new Database(join(dir, 'gateway.db'));
    runMigrations(db);
    mono = 0;
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const lastUnlocked = () =>
    (
      db.prepare(`SELECT value FROM local_config WHERE key = ?`).get(UNLOCKED) as
        { value: string } | undefined
    )?.value;

  it('evaluates at once, then every 30 s, until stopped, with nobody asking for the state', () => {
    const lock = new HardLockManager(
      {} as Config,
      {
        licence: { evaluate: () => ({ activated: true, ...VALID }) as any },
        clock: { isRollbackSuspected: () => false, getLastTrustedTime: () => null },
        monotonicMs: () => mono,
        db,
      },
      { info() {}, error() {}, debug() {}, warn() {} } as any
    );
    const spy = vi.spyOn(globalThis, 'setInterval');
    const stop = startLockTimer(lock);
    // A ref'd timer would keep the process alive after everything else has been shut down.
    expect((spy.mock.results[0]!.value as { hasRef(): boolean }).hasRef()).toBe(false);
    spy.mockRestore();
    expect(lastUnlocked()).toBe('2026-12-01T10:00:00.000Z');

    for (let i = 0; i < 3; i++) {
      mono += 30_000;
      vi.advanceTimersByTime(30_000);
    }
    expect(lastUnlocked()).toBe('2026-12-01T10:01:30.000Z');

    stop();
    expect(vi.getTimerCount()).toBe(0);
    mono += 120_000;
    vi.advanceTimersByTime(120_000);
    expect(lastUnlocked()).toBe('2026-12-01T10:01:30.000Z');
  });

  it('a failing evaluation does not stop the timer or surface as an unhandled rejection', async () => {
    let calls = 0;
    const stop = startLockTimer({
      getHardLockState: async () => {
        calls++;
        throw new Error('boom');
      },
    });
    vi.advanceTimersByTime(60_000);
    await Promise.resolve();
    expect(calls).toBe(3);
    stop();
  });
});
