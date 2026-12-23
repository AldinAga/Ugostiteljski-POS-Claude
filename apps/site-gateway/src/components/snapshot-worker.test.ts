import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { SnapshotWorker, type SnapshotFsOps } from './snapshot-worker.js';

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as any;
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

/** In-memory fake of the fs surface SnapshotWorker needs, so tests never touch real disk. */
function makeFakeFsOps(
  initialFiles: string[] = []
): SnapshotFsOps & { files: string[]; mkdirCalls: string[] } {
  const files = [...initialFiles];
  const mkdirCalls: string[] = [];
  return {
    files,
    mkdirCalls,
    async mkdir(dir: string) {
      mkdirCalls.push(dir);
    },
    async readdir() {
      return [...files];
    },
    async unlink(filePath: string) {
      const name = filePath.split(/[\\/]/).pop()!;
      const idx = files.indexOf(name);
      if (idx === -1) throw new Error(`ENOENT: no such file, unlink '${filePath}'`);
      files.splice(idx, 1);
    },
  };
}

/** The fake backupFns below write no file, so the real integrity check is stubbed here and exercised for real in snapshot-worker.real.test.ts. */
const okVerify = () => ({ ok: true, detail: 'ok' });

describe('SnapshotWorker', () => {
  let db: Database.Database;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    db = makeDb();
    logger = makeLogger();
  });

  afterEach(() => {
    db.close();
  });

  it('takes a snapshot on each tick by invoking the injected backup function with the db and a dest path under snapshotDir', async () => {
    const backupFn = vi.fn().mockResolvedValue(undefined);
    const fsOps = makeFakeFsOps();

    const worker = new SnapshotWorker(
      db,
      logger,
      { snapshotDir: '/data/snapshots', filePrefix: 'gw-snap' },
      backupFn,
      fsOps,
      okVerify
    );

    await worker.snapshotOnce();

    expect(fsOps.mkdirCalls).toContain('/data/snapshots');
    expect(backupFn).toHaveBeenCalledTimes(1);
    const [calledDb, destPath] = backupFn.mock.calls[0];
    expect(calledDb).toBe(db);
    expect(destPath).toMatch(/^[/\\]data[/\\]snapshots[/\\]gw-snap-.*\.db$/);
  });

  it('names snapshots so that lexicographic sort matches chronological order', async () => {
    const backupFn = vi.fn().mockResolvedValue(undefined);
    const fsOps = makeFakeFsOps();
    const worker = new SnapshotWorker(
      db,
      logger,
      { snapshotDir: '/data/snapshots', filePrefix: 'gw-snap' },
      backupFn,
      fsOps,
      okVerify
    );

    await worker.snapshotOnce();
    const firstDest: string = backupFn.mock.calls[0][1];
    // Simulate the file having actually been written, since our fake backupFn is a no-op.
    fsOps.files.push(firstDest.split(/[\\/]/).pop()!);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await worker.snapshotOnce();
    const secondDest: string = backupFn.mock.calls[1][1];

    expect(secondDest > firstDest || secondDest >= firstDest).toBe(true);
  });

  it('prunes the oldest snapshots beyond the configured retention count', async () => {
    const backupFn = vi.fn().mockResolvedValue(undefined);
    // Pre-seed 5 existing snapshot files (already "on disk" per the fake), retention = 3.
    const existing = [
      'gw-snap-2026-01-01T00-00-00-000Z.db',
      'gw-snap-2026-01-02T00-00-00-000Z.db',
      'gw-snap-2026-01-03T00-00-00-000Z.db',
      'gw-snap-2026-01-04T00-00-00-000Z.db',
      'gw-snap-2026-01-05T00-00-00-000Z.db',
    ];
    const fsOps = makeFakeFsOps(existing);

    const worker = new SnapshotWorker(
      db,
      logger,
      { snapshotDir: '/data/snapshots', filePrefix: 'gw-snap', retentionCount: 3 },
      backupFn,
      fsOps,
      okVerify
    );

    // The new snapshot's backupFn is a no-op fake, so simulate the resulting file landing on
    // "disk" the same way a real backupFn writing to destPath would.
    backupFn.mockImplementation(async (_db: unknown, destPath: string) => {
      fsOps.files.push(destPath.split(/[\\/]/).pop()!);
    });

    await worker.snapshotOnce();

    // 5 existing + 1 new = 6 files, retention 3 => 3 oldest pruned, 3 newest (including the
    // brand-new one) remain.
    expect(fsOps.files.length).toBe(3);
    expect(fsOps.files).not.toContain('gw-snap-2026-01-01T00-00-00-000Z.db');
    expect(fsOps.files).not.toContain('gw-snap-2026-01-02T00-00-00-000Z.db');
    expect(fsOps.files).not.toContain('gw-snap-2026-01-03T00-00-00-000Z.db');
    expect(fsOps.files).toContain('gw-snap-2026-01-04T00-00-00-000Z.db');
    expect(fsOps.files).toContain('gw-snap-2026-01-05T00-00-00-000Z.db');
  });

  it('does not prune anything when the number of snapshots is at or below retentionCount', async () => {
    const backupFn = vi.fn().mockResolvedValue(undefined);
    const existing = ['gw-snap-2026-01-01T00-00-00-000Z.db', 'gw-snap-2026-01-02T00-00-00-000Z.db'];
    const fsOps = makeFakeFsOps(existing);

    const worker = new SnapshotWorker(
      db,
      logger,
      { snapshotDir: '/data/snapshots', filePrefix: 'gw-snap', retentionCount: 5 },
      backupFn,
      fsOps,
      okVerify
    );

    await worker.snapshotOnce();

    expect(fsOps.files.length).toBe(2); // no new file was actually added by the no-op backupFn/no pruning happened
  });

  it('does not crash when the backup function throws — logs the error and swallows it', async () => {
    const backupFn = vi.fn().mockRejectedValue(new Error('disk full'));
    const fsOps = makeFakeFsOps();

    const worker = new SnapshotWorker(
      db,
      logger,
      { snapshotDir: '/data/snapshots', filePrefix: 'gw-snap' },
      backupFn,
      fsOps,
      okVerify
    );

    await expect(worker.snapshotOnce()).resolves.toMatchObject({ ok: false });
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.stringContaining('Local snapshot failed')
    );
  });

  it('does not crash when mkdir fails — logs the error and swallows it', async () => {
    const backupFn = vi.fn().mockResolvedValue(undefined);
    const fsOps = makeFakeFsOps();
    fsOps.mkdir = vi.fn().mockRejectedValue(new Error('EACCES: permission denied'));

    const worker = new SnapshotWorker(
      db,
      logger,
      { snapshotDir: '/data/snapshots', filePrefix: 'gw-snap' },
      backupFn,
      fsOps,
      okVerify
    );

    await expect(worker.snapshotOnce()).resolves.toMatchObject({ ok: false });
    expect(backupFn).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalled();
  });

  it('a failed prune of one file does not stop other files from being pruned or crash the cycle', async () => {
    const existing = [
      'gw-snap-2026-01-01T00-00-00-000Z.db',
      'gw-snap-2026-01-02T00-00-00-000Z.db',
      'gw-snap-2026-01-03T00-00-00-000Z.db',
    ];
    const fsOps = makeFakeFsOps(existing);
    const originalUnlink = fsOps.unlink.bind(fsOps);
    fsOps.unlink = vi.fn(async (filePath: string) => {
      if (filePath.includes('2026-01-01')) {
        throw new Error('EBUSY: resource busy or locked');
      }
      return originalUnlink(filePath);
    });

    const backupFn = vi.fn().mockImplementation(async (_db: unknown, destPath: string) => {
      fsOps.files.push(destPath.split(/[\\/]/).pop()!);
    });

    const worker = new SnapshotWorker(
      db,
      logger,
      { snapshotDir: '/data/snapshots', filePrefix: 'gw-snap', retentionCount: 2 },
      backupFn,
      fsOps,
      okVerify
    );

    await expect(worker.snapshotOnce()).resolves.toMatchObject({ ok: true });
    // 3 existing + 1 new = 4, retention 2 => attempts to prune 2 oldest; one fails (2026-01-01,
    // still present), the other (2026-01-02) succeeds despite the first failure.
    expect(fsOps.files).toContain('gw-snap-2026-01-01T00-00-00-000Z.db');
    expect(fsOps.files).not.toContain('gw-snap-2026-01-02T00-00-00-000Z.db');
    expect(logger.warn).toHaveBeenCalled();
  });

  it('start()/stop() control the interval timer without throwing, and stop() is idempotent', () => {
    vi.useFakeTimers();
    try {
      const backupFn = vi.fn().mockResolvedValue(undefined);
      const fsOps = makeFakeFsOps();
      const worker = new SnapshotWorker(
        db,
        logger,
        { snapshotDir: '/data/snapshots', intervalMs: 1000 },
        backupFn,
        fsOps,
        okVerify
      );

      worker.start();
      worker.start(); // idempotent, should not double-schedule
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ snapshotDir: '/data/snapshots' }),
        'Snapshot worker started'
      );

      worker.stop();
      worker.stop(); // idempotent, should not throw
      expect(logger.info).toHaveBeenCalledWith('Snapshot worker stopped');
    } finally {
      vi.useRealTimers();
    }
  });
});
