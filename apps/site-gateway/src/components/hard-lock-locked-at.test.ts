import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/index.js';
import { createGateway } from '../core/gateway.js';
import { runMigrations } from '../database/migrate.js';
import { HardLockManager } from './hard-lock.js';

const KEY = 'hard_lock_locked_at';

describe('hard lock: lockedAt', () => {
  let dir: string;
  let file: string;
  let licence: {
    state: 'VALID' | 'EXPIRED' | 'INVALID';
    revoked?: boolean;
    graceUntil: string | null;
    subscriptionStatus: string | null;
  };
  let warnings: string[];
  let opened: Database.Database[];
  let apps: FastifyInstance[];

  const logger = () =>
    ({
      info: () => {},
      error: () => {},
      debug: () => {},
      warn: (_ctx: unknown, msg?: string) => {
        warnings.push(String(msg ?? _ctx));
      },
    }) as any;

  const open = () => {
    const db = new Database(file);
    runMigrations(db);
    opened.push(db);
    return db;
  };

  const row = (db: Database.Database) =>
    db.prepare(`SELECT value FROM local_config WHERE key = ?`).get(KEY) as
      { value: string } | undefined;

  const at = (iso: string) => vi.setSystemTime(new Date(iso));

  /** A manager over the on-disk database, plus a real gateway that serves its state. */
  const manager = (db: Database.Database | undefined) => {
    const lock = new HardLockManager(
      {} as Config,
      {
        licence: { evaluate: () => ({ activated: true, ...licence }) as any },
        clock: { isRollbackSuspected: () => false, getLastTrustedTime: () => null },
        ...(db ? { db } : {}),
      },
      logger()
    );
    const app = createGateway({} as Config, logger());
    app.get('/state', async () => lock.getHardLockState());
    apps.push(app);
    return { lock, app };
  };

  /** Every write of the lockedAt row fails, as a full disk or a busy database would. */
  const breakWrites = (db: Database.Database) =>
    db.exec(`CREATE TRIGGER refuse_lock_time BEFORE INSERT ON local_config
             WHEN NEW.key = '${KEY}'
             BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  const repairWrites = (db: Database.Database) => db.exec('DROP TRIGGER refuse_lock_time');

  /** Starts unlocked, then the licence expires: this process sees the transition itself. */
  const observeTransition = async (lock: HardLockManager, when: string) => {
    licence = { state: 'VALID', graceUntil: null, subscriptionStatus: null };
    expect((await lock.forceRefresh()).isLocked).toBe(false);
    licence = { state: 'EXPIRED', graceUntil: null, subscriptionStatus: null };
    at(when);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hard-lock-'));
    file = join(dir, 'gateway.db');
    licence = { state: 'EXPIRED', graceUntil: null, subscriptionStatus: null };
    warnings = [];
    opened = [];
    apps = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    at('2026-12-01T10:00:00.000Z');
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const app of apps) await app.close();
    for (const db of opened) if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('where the time comes from', () => {
    it('a transition this process saw is dated when it saw it, and served by the gateway', async () => {
      const { lock, app } = manager(open());
      await observeTransition(lock, '2026-12-02T08:30:00.000Z');
      await lock.forceRefresh();
      const res = await app.inject({ method: 'GET', url: '/state' });
      expect(res.json().lockedAt).toBe('2026-12-02T08:30:00.000Z');
    });

    it('a process that starts already locked, with nothing to date the lock, reports it as unknown', async () => {
      const db = open();
      const state = await manager(db).lock.forceRefresh();
      expect(state.isLocked).toBe(true);
      expect(state.lockedAt).toBeUndefined();
      expect(row(db)).toBeUndefined(); // nothing invented, nothing stored
    });

    it('a plain expiry dates a lock the process did not see begin: the licence says when', async () => {
      licence.graceUntil = '2026-12-01T09:00:00.000Z';
      at('2026-12-01T12:00:00.000Z'); // first looked at three hours after the licence ended
      const db = open();
      const state = await manager(db).lock.forceRefresh();
      expect(state.lockedAt).toBe('2026-12-01T09:00:00.000Z');
      expect(row(db)).toEqual({ value: '2026-12-01T09:00:00.000Z' });
    });

    it('the earlier of what was seen and what the licence says wins', async () => {
      const { lock } = manager(open());
      await observeTransition(lock, '2026-12-01T10:00:00.000Z');
      licence.graceUntil = '2026-12-01T08:00:00.000Z';
      expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T08:00:00.000Z');
    });

    it.each(['suspended', 'cancelled'])(
      'a %s subscription locks at a time the licence does not state, so its graceUntil never dates it',
      async (status) => {
        licence.graceUntil = '2026-12-01T09:00:00.000Z';
        licence.subscriptionStatus = status;
        const state = await manager(open()).lock.forceRefresh();
        expect(state.isLocked).toBe(true);
        expect(state.lockedAt).toBeUndefined();
      }
    );

    it('a cancelled subscription seen locking is dated by the sighting, not by an older graceUntil', async () => {
      const { lock } = manager(open());
      await observeTransition(lock, '2026-12-01T10:00:00.000Z');
      licence.graceUntil = '2026-12-01T07:00:00.000Z';
      licence.subscriptionStatus = 'cancelled';
      expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T10:00:00.000Z');
    });

    it.each(['2026-12-01T18:00:00.000Z', '2026-12-01T10:00:30.000Z'])(
      'an expiry that has not happened yet (%s) cannot be the cause and dates nothing',
      async (graceUntil) => {
        licence.graceUntil = graceUntil; // the second is inside the one-minute slack of a stored row
        expect((await manager(open()).lock.forceRefresh()).lockedAt).toBeUndefined();
      }
    );

    it.each([
      ['an invalid licence', { state: 'INVALID' as const }],
      ['a revoked installation', { state: 'EXPIRED' as const, revoked: true }],
    ])('%s is not an expiry: graceUntil in the past dates nothing', async (_name, change) => {
      licence = { ...licence, ...change, graceUntil: '2026-12-01T09:00:00.000Z' };
      const state = await manager(open()).lock.forceRefresh();
      expect(state.isLocked).toBe(true);
      expect(state.lockedAt).toBeUndefined();
    });

    it('a bill adopted between the expiry and the first look is not "open before the lock"', async () => {
      licence.graceUntil = '2026-12-01T09:00:00.000Z';
      at('2026-12-01T12:00:00.000Z');
      const { lockedAt } = await manager(open()).lock.forceRefresh();
      // local_orders.created_at is SQLite "YYYY-MM-DD HH:MM:SS" (UTC, no Z): compare parsed dates.
      const createdAt = Date.parse('2026-12-01 10:30:00'.replace(' ', 'T') + 'Z');
      expect(createdAt < Date.parse(lockedAt!)).toBe(false);
      expect('2026-12-01 10:30:00' < lockedAt!).toBe(true); // the string comparison gets it wrong
    });

    it('is dated by the trusted clock, not the local one', async () => {
      const lock = new HardLockManager(
        {} as Config,
        {
          licence: { evaluate: () => ({ activated: true, ...licence }) as any },
          clock: {
            isRollbackSuspected: () => false,
            getLastTrustedTime: () => null,
            // The local clock was set back to 10:00; the trusted floor says it is later.
            getTrustedNow: () => new Date('2026-12-01T12:00:00.000Z'),
          },
          db: open(),
        },
        logger()
      );
      licence = { state: 'VALID', graceUntil: null, subscriptionStatus: null };
      await lock.forceRefresh();
      licence = { state: 'EXPIRED', graceUntil: null, subscriptionStatus: null };
      expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T12:00:00.000Z');
    });

    it('without a database there is no lockedAt (it could not survive a restart)', async () => {
      const { lock } = manager(undefined);
      await observeTransition(lock, '2026-12-01T11:00:00.000Z');
      const state = await lock.forceRefresh();
      expect(state.isLocked).toBe(true);
      expect(state.lockedAt).toBeUndefined();
    });
  });

  describe('restart and an unavailable database', () => {
    it('survives a restart: a new manager over the reopened database keeps the time the first saw', async () => {
      const first = manager(open());
      await observeTransition(first.lock, '2026-12-01T10:00:00.000Z');
      expect((await first.lock.forceRefresh()).lockedAt).toBe('2026-12-01T10:00:00.000Z');
      opened[0]!.close();

      at('2026-12-05T12:00:00.000Z');
      const state = await manager(open()).lock.forceRefresh(); // starts locked, saw nothing itself
      expect(state.isLocked).toBe(true);
      expect(state.lockedAt).toBe('2026-12-01T10:00:00.000Z');
    });

    it('a restart that finds no row does not start a new time', async () => {
      const first = manager(open());
      await observeTransition(first.lock, '2026-12-01T10:00:00.000Z');
      await first.lock.forceRefresh();
      opened[0]!.exec(`DELETE FROM local_config WHERE key = '${KEY}'`); // a fresh database
      opened[0]!.close();

      at('2026-12-05T12:00:00.000Z');
      expect((await manager(open()).lock.forceRefresh()).lockedAt).toBeUndefined();
    });

    it('locking again while already locked does not move it', async () => {
      const { lock } = manager(open());
      await observeTransition(lock, '2026-12-01T10:00:00.000Z');
      const first = await lock.forceRefresh();
      at('2026-12-03T00:00:00.000Z');
      expect((await lock.forceRefresh()).lockedAt).toBe(first.lockedAt);
    });

    it('observed: a database that fails from 10:00 to 12:00 still stores 10:00', async () => {
      const db = open();
      breakWrites(db);
      const { lock } = manager(db);
      await observeTransition(lock, '2026-12-01T10:00:00.000Z');

      const failed = await lock.forceRefresh();
      expect(failed.isLocked).toBe(true);
      expect(failed.lockedAt).toBeUndefined();

      at('2026-12-01T12:00:00.000Z');
      repairWrites(db);
      expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T10:00:00.000Z');
      expect(row(db)).toEqual({ value: '2026-12-01T10:00:00.000Z' });
    });

    it('expiry: after a restart and a database outage the licence still dates it 09:00', async () => {
      licence.graceUntil = '2026-12-01T09:00:00.000Z';
      const db = open();
      breakWrites(db);
      const { lock } = manager(db);
      expect((await lock.forceRefresh()).lockedAt).toBeUndefined();

      at('2026-12-01T12:00:00.000Z');
      repairWrites(db);
      expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T09:00:00.000Z');
      expect(row(db)).toEqual({ value: '2026-12-01T09:00:00.000Z' });
    });

    it('unknown: a restart, an outage and a later write still leave the time unknown', async () => {
      const db = open();
      breakWrites(db);
      const { lock } = manager(db);
      expect((await lock.forceRefresh()).lockedAt).toBeUndefined();

      at('2026-12-01T12:00:00.000Z');
      repairWrites(db);
      const state = await lock.forceRefresh();
      expect(state.isLocked).toBe(true);
      expect(state.lockedAt).toBeUndefined(); // 12:00 would be an invention
      expect(row(db)).toBeUndefined();
    });

    it('a row written by another process in between is kept (claim, not overwrite)', async () => {
      const real = open();
      let raced = false;
      // The first read says "no row" although another process has just stored 09:00.
      const racing = new Proxy(real, {
        get(target, prop) {
          if (prop === 'prepare') {
            return (sql: string) => {
              if (!raced && sql.startsWith('SELECT value')) {
                raced = true;
                target
                  .prepare(`INSERT INTO local_config (key, value) VALUES (?, ?)`)
                  .run(KEY, '2026-12-01T09:00:00.000Z');
                return { get: () => undefined };
              }
              return target.prepare(sql);
            };
          }
          const v = (target as any)[prop];
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }) as Database.Database;
      licence.graceUntil = '2026-12-01T09:30:00.000Z';
      expect((await manager(racing).lock.forceRefresh()).lockedAt).toBe('2026-12-01T09:00:00.000Z');
    });

    it('a stored time later than what the gateway knows is capped by it', async () => {
      const db = open();
      db.prepare(`INSERT INTO local_config (key, value) VALUES (?, ?)`).run(
        KEY,
        '2026-12-01T09:50:00.000Z'
      );
      licence.graceUntil = '2026-12-01T09:00:00.000Z';
      expect((await manager(db).lock.forceRefresh()).lockedAt).toBe('2026-12-01T09:00:00.000Z');
    });

    it('a database that stops answering later does not keep serving the cached time', async () => {
      const db = open();
      const { lock } = manager(db);
      await observeTransition(lock, '2026-12-01T10:00:00.000Z');
      expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T10:00:00.000Z');

      db.exec('ALTER TABLE local_config RENAME TO local_config_gone');
      const state = await lock.forceRefresh();
      expect(state.isLocked).toBe(true);
      expect(state.lockedAt).toBeUndefined();
    });
  });

  describe('unlocking', () => {
    it('deletes the row and forgets the sighting, so the next lock gets a new time', async () => {
      const db = open();
      const { lock } = manager(db);
      await observeTransition(lock, '2026-12-01T10:00:00.000Z');
      await lock.forceRefresh();

      licence = { state: 'VALID', graceUntil: null, subscriptionStatus: null };
      const unlocked = await lock.forceRefresh();
      expect(unlocked.lockedAt).toBeUndefined();
      expect(row(db)).toBeUndefined();

      licence = { state: 'EXPIRED', graceUntil: null, subscriptionStatus: null };
      at('2026-12-09T09:00:00.000Z');
      expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-09T09:00:00.000Z');
    });

    it('a delete that fails does not break the unlock, and the stale row is never used for the next lock', async () => {
      const db = open();
      const { lock } = manager(db);
      await observeTransition(lock, '2026-12-01T10:00:00.000Z');
      await lock.forceRefresh();
      expect(row(db)).toEqual({ value: '2026-12-01T10:00:00.000Z' });

      db.exec(`CREATE TRIGGER refuse_delete BEFORE DELETE ON local_config
               WHEN OLD.key = '${KEY}'
               BEGIN SELECT RAISE(ABORT, 'database is locked'); END`);
      licence = { state: 'VALID', graceUntil: null, subscriptionStatus: null };
      const unlocked = await lock.forceRefresh();
      expect(unlocked.isLocked).toBe(false);
      expect(unlocked.lockedAt).toBeUndefined();

      // Locked again while the old row is still there and still cannot be deleted: unknown.
      licence = { state: 'EXPIRED', graceUntil: null, subscriptionStatus: null };
      at('2026-12-03T09:00:00.000Z');
      const stillBroken = await lock.forceRefresh();
      expect(stillBroken.isLocked).toBe(true);
      expect(stillBroken.lockedAt).toBeUndefined();

      // Once the delete works, the new lock is dated by its own sighting.
      db.exec('DROP TRIGGER refuse_delete');
      expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-03T09:00:00.000Z');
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
    ])('%j is never handed out', async (garbage) => {
      const db = open();
      db.prepare(`INSERT INTO local_config (key, value) VALUES (?, ?)`).run(KEY, garbage);
      const state = await manager(db).lock.forceRefresh();
      expect(state.isLocked).toBe(true);
      expect(state.lockedAt).toBeUndefined();
    });

    it('half a minute ahead of the trusted clock is within the slack', async () => {
      const db = open();
      db.prepare(`INSERT INTO local_config (key, value) VALUES (?, ?)`).run(
        KEY,
        '2026-12-01T10:00:30.000Z'
      );
      expect((await manager(db).lock.forceRefresh()).lockedAt).toBe('2026-12-01T10:00:30.000Z');
    });

    it('is reported once per appearance, not on every evaluation', async () => {
      const db = open();
      db.prepare(`INSERT INTO local_config (key, value) VALUES (?, ?)`).run(KEY, 'garbage');
      const { lock } = manager(db);
      for (let i = 0; i < 4; i++) await lock.forceRefresh();
      expect(warnings.filter((w) => w.includes(KEY))).toHaveLength(1);

      // Unlocked and locked again with another bad row: a new appearance, reported again.
      licence = { state: 'VALID', graceUntil: null, subscriptionStatus: null };
      await lock.forceRefresh();
      db.prepare(`INSERT INTO local_config (key, value) VALUES (?, ?)`).run(KEY, 'garbage 2');
      licence = { state: 'EXPIRED', graceUntil: null, subscriptionStatus: null };
      await lock.forceRefresh();
      expect(warnings.filter((w) => w.includes(KEY))).toHaveLength(2);
    });
  });
});
