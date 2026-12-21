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

const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

describe('hard lock: lockedAt', () => {
  let dir: string;
  let file: string;
  let licenceState: 'VALID' | 'EXPIRED';
  let opened: Database.Database[];
  let apps: FastifyInstance[];

  const open = () => {
    const db = new Database(file);
    runMigrations(db);
    opened.push(db);
    return db;
  };

  /** A manager over the on-disk database, plus a real gateway that serves its state. */
  const manager = (db: Database.Database) => {
    const lock = new HardLockManager(
      {} as Config,
      {
        licence: { evaluate: () => ({ activated: true, state: licenceState }) as any },
        clock: { isRollbackSuspected: () => false, getLastTrustedTime: () => null },
        db,
      },
      silent
    );
    const app = createGateway({} as Config, silent);
    app.get('/state', async () => lock.getHardLockState());
    apps.push(app);
    return { lock, app };
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hard-lock-'));
    file = join(dir, 'gateway.db');
    licenceState = 'EXPIRED';
    opened = [];
    apps = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const app of apps) await app.close();
    for (const db of opened) if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('is set on the unlocked -> locked transition and served by the gateway', async () => {
    licenceState = 'VALID';
    const { lock, app } = manager(open());
    const before = await lock.forceRefresh();
    expect(before.isLocked).toBe(false);
    expect(before.lockedAt).toBeUndefined();

    licenceState = 'EXPIRED';
    vi.setSystemTime(new Date('2026-12-02T08:30:00.000Z'));
    await lock.forceRefresh();
    const res = await app.inject({ method: 'GET', url: '/state' });
    expect(res.json().lockedAt).toBe('2026-12-02T08:30:00.000Z');
  });

  it('survives a restart: a reopened database and a new manager keep the original time', async () => {
    const first = manager(open());
    expect((await first.lock.forceRefresh()).lockedAt).toBe('2026-12-01T10:00:00.000Z');
    opened[0]!.close();

    vi.setSystemTime(new Date('2026-12-05T12:00:00.000Z'));
    const second = manager(open());
    const state = await second.lock.forceRefresh();
    expect(state.isLocked).toBe(true);
    expect(state.lockedAt).toBe('2026-12-01T10:00:00.000Z');
  });

  it('locking again while already locked does not move it', async () => {
    const { lock } = manager(open());
    const first = await lock.forceRefresh();
    vi.setSystemTime(new Date('2026-12-03T00:00:00.000Z'));
    const again = await lock.forceRefresh();
    expect(again.lockedAt).toBe(first.lockedAt);
  });

  it('a time that cannot be stored is not handed out: locked, but lockedAt is absent, then retried', async () => {
    const db = open();
    db.exec(`CREATE TRIGGER refuse_lock_time BEFORE INSERT ON local_config
             WHEN NEW.key = 'hard_lock_locked_at'
             BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    const { lock } = manager(db);

    const failed = await lock.forceRefresh();
    expect(failed.isLocked).toBe(true);
    expect(failed.lockedAt).toBeUndefined();
    // Nothing is cached in memory either: a later restart could not reproduce that time.
    expect((await lock.forceRefresh()).lockedAt).toBeUndefined();

    // The database comes back two hours later. The lock began at 10:00 and the row must say so:
    // a bill adopted at 10:30 is not "open before the lock" if the row said 12:00.
    vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'));
    db.exec('DROP TRIGGER refuse_lock_time');
    expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T10:00:00.000Z');
    expect(
      db.prepare(`SELECT value FROM local_config WHERE key = 'hard_lock_locked_at'`).get()
    ).toEqual({ value: '2026-12-01T10:00:00.000Z' });
  });

  it('unlocking forgets the first-seen time: the next lock starts from its own moment', async () => {
    const db = open();
    db.exec(`CREATE TRIGGER refuse_lock_time BEFORE INSERT ON local_config
             WHEN NEW.key = 'hard_lock_locked_at'
             BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    const { lock } = manager(db);
    await lock.forceRefresh(); // locked at 10:00, cannot be stored

    licenceState = 'VALID';
    await lock.forceRefresh();
    db.exec('DROP TRIGGER refuse_lock_time');
    licenceState = 'EXPIRED';
    vi.setSystemTime(new Date('2026-12-03T09:00:00.000Z'));
    expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-03T09:00:00.000Z');
  });

  it('a row written by another process between the read and the write is kept (claim, not overwrite)', async () => {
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
                .run('hard_lock_locked_at', '2026-12-01T09:00:00.000Z');
              return { get: () => undefined };
            }
            return target.prepare(sql);
          };
        }
        const v = (target as any)[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as Database.Database;
    const { lock } = manager(racing);
    expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T09:00:00.000Z');
  });

  it.each(['not a date', '', '2026-13-45'])(
    'a stored value that is not a date (%j) is never handed out',
    async (garbage) => {
      const db = open();
      db.prepare(`INSERT INTO local_config (key, value) VALUES (?, ?)`).run(
        'hard_lock_locked_at',
        garbage
      );
      const { lock } = manager(db);
      const state = await lock.forceRefresh();
      expect(state.isLocked).toBe(true);
      expect(state.lockedAt).toBeUndefined();
    }
  );

  it('a database that stops answering later does not keep serving the cached time', async () => {
    const db = open();
    const { lock } = manager(db);
    expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T10:00:00.000Z');

    db.exec('ALTER TABLE local_config RENAME TO local_config_gone');
    const state = await lock.forceRefresh();
    expect(state.isLocked).toBe(true);
    expect(state.lockedAt).toBeUndefined();
  });

  it('without a database there is no lockedAt (it could not survive a restart)', async () => {
    const lock = new HardLockManager(
      {} as Config,
      {
        licence: { evaluate: () => ({ activated: true, state: 'EXPIRED' }) as any },
        clock: { isRollbackSuspected: () => false, getLastTrustedTime: () => null },
      },
      silent
    );
    const state = await lock.forceRefresh();
    expect(state.isLocked).toBe(true);
    expect(state.lockedAt).toBeUndefined();
  });

  it('is dated by the trusted clock, not the local one', async () => {
    const lock = new HardLockManager(
      {} as Config,
      {
        licence: { evaluate: () => ({ activated: true, state: 'EXPIRED' }) as any },
        clock: {
          isRollbackSuspected: () => false,
          getLastTrustedTime: () => null,
          // The local clock was set back to 10:00; the trusted floor says it is later.
          getTrustedNow: () => new Date('2026-12-01T12:00:00.000Z'),
        },
        db: open(),
      },
      silent
    );
    expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-01T12:00:00.000Z');
  });

  it('unlocking deletes it, so the next lock gets a new time', async () => {
    const db = open();
    const { lock } = manager(db);
    await lock.forceRefresh();

    licenceState = 'VALID';
    const unlocked = await lock.forceRefresh();
    expect(unlocked.lockedAt).toBeUndefined();
    expect(db.prepare(`SELECT 1 FROM local_config WHERE key = 'hard_lock_locked_at'`).get()).toBe(
      undefined
    );

    licenceState = 'EXPIRED';
    vi.setSystemTime(new Date('2026-12-09T09:00:00.000Z'));
    expect((await lock.forceRefresh()).lockedAt).toBe('2026-12-09T09:00:00.000Z');
  });
});
