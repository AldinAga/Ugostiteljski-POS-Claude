import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SnapshotWorker } from './snapshot-worker.js';
import { integrityCheck } from '../database/integrity.js';
import {
  corruptMidFile,
  countRows,
  insertPair,
  makeTempDir,
  openGatewayDb,
  removeDir,
} from '../test-support/real-db.js';

/**
 * SnapshotWorker against a REAL database file in a temp dir. The older snapshot-worker.test.ts
 * proves the timer/pruning plumbing with fakes; nothing there can show that the file written is
 * a usable copy, which is the only thing a backup is for.
 */

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
}

const NAME = /^site-gateway-snapshot-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db$/;

describe('SnapshotWorker (real SQLite files)', () => {
  let dir: string;
  let snapDir: string;
  let dbFile: string;
  let db: Database.Database;

  beforeEach(() => {
    dir = makeTempDir();
    snapDir = path.join(dir, 'snapshots');
    dbFile = path.join(dir, 'site-gateway.db');
  });

  afterEach(() => {
    if (db?.open) db.close();
    removeDir(dir);
  });

  const snapshots = () => (fs.existsSync(snapDir) ? fs.readdirSync(snapDir) : []);

  it('writes one openable, integrity-checked file that holds rows still sitting in the WAL', async () => {
    db = openGatewayDb(dbFile, 50);
    for (let i = 0; i < 20; i++) insertPair(db);
    // The rows live ONLY in the -wal file: a raw copy of the main file would lose all 20 of them.
    expect(fs.statSync(`${dbFile}-wal`).size).toBeGreaterThan(0);

    const worker = new SnapshotWorker(db, makeLogger(), { snapshotDir: snapDir });
    const result = await worker.snapshotOnce();

    expect(result.ok).toBe(true);
    expect(snapshots()).toHaveLength(1);
    expect(snapshots()[0]).toMatch(NAME);
    const file = path.join(snapDir, snapshots()[0]!);
    expect(integrityCheck(file).ok).toBe(true);
    expect(countRows(file, 'backup_probe')).toBe(70);
    expect(countRows(file, 'backup_pair')).toBe(20);
    // Single self-contained file: nothing else (no -wal/-shm) is left beside it.
    expect(snapshots()).toEqual([snapshots()[0]]);
  });

  it('is a consistent snapshot while a second connection keeps writing (pairs never torn)', async () => {
    db = openGatewayDb(dbFile, 6000); // several MB, so the backup takes many cycles
    const writer = new Database(dbFile);
    writer.pragma('journal_mode = WAL');
    let writes = 0;
    const initialPairs = 0;

    const worker = new SnapshotWorker(db, makeLogger(), { snapshotDir: snapDir }, (source, dest) =>
      source.backup(dest, {
        progress: () => {
          // Writes from another connection restart the backup, so bound them: the backup must
          // still finish, and what it finishes with must be one point in time.
          if (writes < 10) {
            insertPair(writer);
            writes++;
          }
          return 40;
        },
      })
    );
    const result = await worker.snapshotOnce();
    writer.close();

    expect(result.ok).toBe(true);
    expect(writes).toBe(10); // the writes really interleaved with the backup
    const file = path.join(snapDir, snapshots()[0]!);
    expect(integrityCheck(file).ok).toBe(true);
    const probes = countRows(file, 'backup_probe');
    const pairs = countRows(file, 'backup_pair');
    expect(pairs).toBeGreaterThanOrEqual(initialPairs);
    // Every pair transaction inserted one row in each table; a torn copy would differ.
    expect(probes - 6000).toBe(pairs);
  });

  it('rejects a damaged copy: deletes it and records an honest failure, never a success', async () => {
    db = openGatewayDb(dbFile, 6000);
    // Control: the damage this test uses is invisible to everything except integrity_check.
    const control = path.join(dir, 'control.db');
    await db.backup(control);
    corruptMidFile(control);
    const c = new Database(control);
    expect(() => c.prepare('SELECT MAX(version) FROM schema_version').get()).not.toThrow();
    c.close();
    expect(integrityCheck(control).ok).toBe(false);

    const logger = makeLogger();
    const worker = new SnapshotWorker(
      db,
      logger,
      { snapshotDir: snapDir },
      async (source, dest) => {
        await source.backup(dest);
        corruptMidFile(dest);
      }
    );
    const result = await worker.snapshotOnce();

    expect(result).toMatchObject({ ok: false, code: 'INTEGRITY_FAILED' });
    expect(snapshots()).toEqual([]); // the bad file is gone, not left as a "recovery point"
    const status = worker.status();
    expect(status.lastBackupOk).toBe(false);
    expect(status.lastBackupAt).toBeNull(); // no successful backup has ever happened
    expect(status.lastBackupCode).toBe('INTEGRITY_FAILED');
    expect(status.lastBackupError).toMatch(/\S/);
  });

  it('reports an unwritable target honestly and prunes nothing', async () => {
    db = openGatewayDb(dbFile, 5);
    // A directory path whose parent is a regular file cannot be created, on every OS.
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');
    const logger = makeLogger();
    const worker = new SnapshotWorker(db, logger, {
      snapshotDir: path.join(blocker, 'snapshots'),
    });

    const result = await worker.snapshotOnce();

    expect(result).toMatchObject({ ok: false, code: 'BACKUP_FAILED' });
    const status = worker.status();
    expect(status).toMatchObject({ lastBackupOk: false, lastBackupAt: null });
    expect(status.lastBackupAttemptAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // Raw OS error text (it carries paths) goes to the log, never into the status fields.
    expect(status.lastBackupError).not.toContain(blocker);
    expect(logger.error).toHaveBeenCalled();
  });

  it('removes the partial file when the backup itself throws', async () => {
    db = openGatewayDb(dbFile, 5);
    const worker = new SnapshotWorker(
      db,
      makeLogger(),
      { snapshotDir: snapDir },
      async (_s, dest) => {
        fs.writeFileSync(dest, 'half a database');
        throw new Error('ENOSPC: no space left on device');
      }
    );

    const result = await worker.snapshotOnce();

    expect(result).toMatchObject({ ok: false, code: 'BACKUP_FAILED' });
    expect(snapshots()).toEqual([]);
  });

  it('a later success clears the failure and sets lastBackupAt', async () => {
    db = openGatewayDb(dbFile, 5);
    let fail = true;
    const worker = new SnapshotWorker(
      db,
      makeLogger(),
      { snapshotDir: snapDir },
      async (s, dest) => {
        if (fail) throw new Error('boom');
        await s.backup(dest);
      }
    );
    await worker.snapshotOnce();
    expect(worker.status().lastBackupOk).toBe(false);

    fail = false;
    const result = await worker.snapshotOnce();

    expect(result.ok).toBe(true);
    expect(worker.status()).toMatchObject({ lastBackupOk: true, lastBackupError: null });
    expect(worker.status().lastBackupAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('reports "already running" instead of a fake success when a backup is in flight', async () => {
    db = openGatewayDb(dbFile, 5);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const worker = new SnapshotWorker(
      db,
      makeLogger(),
      { snapshotDir: snapDir },
      async (s, dest) => {
        await gate;
        await s.backup(dest);
      }
    );
    const first = worker.snapshotOnce();
    await new Promise((r) => setTimeout(r, 20));

    const second = await worker.snapshotOnce();
    expect(second).toMatchObject({ ok: false, code: 'ALREADY_RUNNING' });
    expect(worker.status().lastBackupOk).toBeNull(); // the refused call recorded nothing

    release();
    expect((await first).ok).toBe(true);
  });

  describe('retention', () => {
    const old = (d: string) => `site-gateway-snapshot-${d}T00-00-00-000Z.db`;

    it('deletes only old files of the exact backup name pattern and never a foreign file', async () => {
      db = openGatewayDb(dbFile, 5);
      fs.mkdirSync(snapDir, { recursive: true });
      const mine = [old('2026-01-01'), old('2026-01-02'), old('2026-01-03'), old('2026-01-04')];
      // None of these were created by the worker, although most start and end like a snapshot.
      const foreign = [
        'site-gateway-snapshot-mine.db',
        'site-gateway-snapshot-2026-01-01T00-00-00-000Z.db.bak',
        'site-gateway-snapshot-2026-01-01.db',
        'other-snapshot-2026-01-01T00-00-00-000Z.db',
        'notes.txt',
        'site-gateway.db',
      ];
      for (const f of [...mine, ...foreign]) fs.writeFileSync(path.join(snapDir, f), 'x');

      const worker = new SnapshotWorker(db, makeLogger(), {
        snapshotDir: snapDir,
        retentionCount: 3,
      });
      const result = await worker.snapshotOnce();
      expect(result.ok).toBe(true);

      const left = snapshots();
      for (const f of foreign) expect(left, f).toContain(f);
      // 4 old + 1 new = 5 matching files, keep 3: the two oldest go, the newest stay.
      expect(left).not.toContain(old('2026-01-01'));
      expect(left).not.toContain(old('2026-01-02'));
      expect(left).toContain(old('2026-01-03'));
      expect(left).toContain(old('2026-01-04'));
      expect(left.filter((n) => NAME.test(n))).toHaveLength(3);
    });

    it('never deletes the copy it just took, even when the clock went back and it sorts first', async () => {
      db = openGatewayDb(dbFile, 5);
      fs.mkdirSync(snapDir, { recursive: true });
      // Copies stamped by a clock that was set far AHEAD, then corrected: today's name sorts first.
      const future = [old('2099-01-01'), old('2099-01-02'), old('2099-01-03')];
      for (const f of future) fs.writeFileSync(path.join(snapDir, f), 'x');
      const worker = new SnapshotWorker(db, makeLogger(), {
        snapshotDir: snapDir,
        retentionCount: 3,
      });

      const result = await worker.snapshotOnce();

      expect(result.ok).toBe(true);
      const taken = path.basename((result as { file: string }).file);
      // The reported success is real: the file it names is there and is a sound database.
      expect(snapshots()).toContain(taken);
      expect(integrityCheck(path.join(snapDir, taken)).ok).toBe(true);
      // One went to make room: the oldest by name among the OTHERS.
      expect(snapshots()).not.toContain(old('2099-01-01'));
      expect(snapshots().filter((n) => NAME.test(n))).toHaveLength(3);
    });

    it('after a clock that ran ahead, repeated runs clear the future-stamped copies first and keep every real one', async () => {
      db = openGatewayDb(dbFile, 5);
      fs.mkdirSync(snapDir, { recursive: true });
      const future = [old('2099-01-01'), old('2099-01-02'), old('2099-01-03')];
      for (const f of future) fs.writeFileSync(path.join(snapDir, f), 'x');
      const worker = new SnapshotWorker(db, makeLogger(), {
        snapshotDir: snapDir,
        retentionCount: 3,
      });
      const takeOne = async () => {
        const r = await worker.snapshotOnce();
        expect(r.ok).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 5)); // distinct millisecond names
        return path.basename((r as { file: string }).file);
      };

      const b1 = await takeOne();
      expect(snapshots()).toContain(b1);
      expect(snapshots()).not.toContain(old('2099-01-01')); // the oldest future copy goes first

      const b2 = await takeOne();
      // Both real copies survive; the future ones are what made room.
      expect(snapshots()).toContain(b1);
      expect(snapshots()).toContain(b2);
      expect(snapshots()).not.toContain(old('2099-01-02'));
      expect(snapshots().filter((n) => NAME.test(n))).toHaveLength(3);

      const b3 = await takeOne();
      expect(
        snapshots()
          .filter((n) => NAME.test(n))
          .sort()
      ).toEqual([b1, b2, b3].sort());
    });

    it('does not prune when the new backup failed (a failing disk must not eat the good ones)', async () => {
      db = openGatewayDb(dbFile, 5);
      fs.mkdirSync(snapDir, { recursive: true });
      const mine = [old('2026-01-01'), old('2026-01-02'), old('2026-01-03')];
      for (const f of mine) fs.writeFileSync(path.join(snapDir, f), 'x');
      const worker = new SnapshotWorker(
        db,
        makeLogger(),
        { snapshotDir: snapDir, retentionCount: 1 },
        async () => {
          throw new Error('boom');
        }
      );

      await worker.snapshotOnce();

      expect(snapshots().sort()).toEqual(mine);
    });
  });
});
