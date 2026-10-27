import type Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import type { Logger } from '../core/logger.js';
import { inFlightWork } from '../core/in-flight.js';

/**
 * Periodic local snapshot worker for the Site Gateway's SQLite database.
 *
 * Closes docs/architecture/deployment-topology.md §7.2 "Periodični secure
 * snapshot važnih lokalnih podataka" — the WAL journal already makes the
 * live database durable across a restart (see database/connection.ts), but
 * WAL alone does not protect against disk failure/corruption of the single
 * `site-gateway.db` file itself. This worker periodically writes a
 * consistent, point-in-time copy to a separate directory (ideally on a
 * different disk/volume than the live DB, though that is an operator
 * deployment choice, not something this worker enforces) so a corrupted or
 * lost primary file has a recent recovery point.
 *
 * ── Why NOT a raw file copy ──────────────────────────────────────────────
 * A plain `fs.copyFile('site-gateway.db', dest)` while the database is in
 * WAL mode is unsafe: WAL mode keeps recent writes in a separate `-wal`
 * file and only periodically checkpoints them into the main db file, so a
 * raw copy of just the main file can miss committed transactions that are
 * still sitting in the WAL, or — worse — copy the main file mid-write and
 * capture a torn/inconsistent page. Copying three files (`.db`, `-wal`,
 * `-shm`) doesn't fully solve it either, since nothing guarantees they are
 * copied atomically relative to each other or to a concurrent writer.
 *
 * ── Why db.backup() ──────────────────────────────────────────────────────
 * better-sqlite3's `Database.prototype.backup()` wraps SQLite's own Online
 * Backup API (the same primitive behind the `sqlite3 .backup` CLI command
 * and `VACUUM INTO`). It copies the database page-by-page while holding
 * only the locks SQLite itself needs, is safe to run against a live
 * WAL-mode database with concurrent readers/writers, and produces a single
 * self-contained, immediately-openable `.db` file at the destination (no
 * separate `-wal`/`-shm` files to manage). This is the correct, documented
 * safe-copy mechanism for a live SQLite database and is why it is used
 * here instead of a raw copy or shelling out to the `sqlite3` CLI (which
 * may not be installed on every target machine, whereas better-sqlite3 is
 * already a direct dependency).
 */

export interface SnapshotWorkerConfig {
  snapshotDir: string;
  intervalMs?: number;
  retentionCount?: number;
  filePrefix?: string;
}

/** Injectable so tests can assert on the exact (db, destPath) call without touching real disk I/O. */
export type BackupFn = (db: Database.Database, destinationPath: string) => Promise<unknown>;

/** Minimal fs surface the worker needs — injectable for testing failure paths without a real filesystem. */
export interface SnapshotFsOps {
  mkdir(dir: string): Promise<void>;
  readdir(dir: string): Promise<string[]>;
  unlink(filePath: string): Promise<void>;
}

const DEFAULTS = {
  intervalMs: 6 * 60 * 60 * 1000, // 6 hours — frequent enough to bound the recovery gap
  // documented in docs/runbooks/local-recovery-procedure.md, infrequent
  // enough not to meaningfully compete with print/order traffic for disk
  // I/O on modest restaurant hardware.
  retentionCount: 14, // at a 6h default interval, 14 snapshots ~= 3.5 days of history
  filePrefix: 'site-gateway-snapshot',
};

function defaultBackupFn(db: Database.Database, destinationPath: string): Promise<unknown> {
  return db.backup(destinationPath);
}

const defaultFsOps: SnapshotFsOps = {
  mkdir: async (dir: string) => {
    await fs.promises.mkdir(dir, { recursive: true });
  },
  readdir: (dir: string) => fs.promises.readdir(dir),
  unlink: (filePath: string) => fs.promises.unlink(filePath),
};

export class SnapshotWorker {
  private db: Database.Database;
  private logger: Logger;
  private cfg: Required<SnapshotWorkerConfig>;
  private backupFn: BackupFn;
  private fsOps: SnapshotFsOps;
  private running = false;
  private intervalId: NodeJS.Timeout | null = null;
  private snapshotting = false;

  constructor(
    db: Database.Database,
    logger: Logger,
    config: SnapshotWorkerConfig,
    backupFn: BackupFn = defaultBackupFn,
    fsOps: SnapshotFsOps = defaultFsOps
  ) {
    this.db = db;
    this.logger = logger;
    this.backupFn = backupFn;
    this.fsOps = fsOps;
    this.cfg = {
      snapshotDir: config.snapshotDir,
      intervalMs: config.intervalMs ?? DEFAULTS.intervalMs,
      retentionCount: config.retentionCount ?? DEFAULTS.retentionCount,
      filePrefix: config.filePrefix ?? DEFAULTS.filePrefix,
    };
  }

  start(): void {
    if (this.running) return;

    this.running = true;
    this.logger.info(
      { snapshotDir: this.cfg.snapshotDir, intervalMs: this.cfg.intervalMs },
      'Snapshot worker started'
    );

    this.intervalId = setInterval(() => {
      void inFlightWork.track('snapshot-worker', this.snapshotOnce());
    }, this.cfg.intervalMs);
    if (typeof this.intervalId.unref === 'function') {
      this.intervalId.unref();
    }
  }

  stop(): void {
    if (!this.running) return;

    this.running = false;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.logger.info('Snapshot worker stopped');
  }

  /**
   * Public, awaitable single snapshot cycle — used by start()'s timer and
   * directly by tests. Never throws: a failed snapshot attempt is logged
   * and swallowed so it can never crash the gateway process or block the
   * next scheduled attempt.
   */
  async snapshotOnce(): Promise<void> {
    if (this.snapshotting) return; // guard against overlapping runs if a backup is slow
    this.snapshotting = true;
    try {
      await this.takeSnapshot();
      await this.pruneOldSnapshots();
    } catch (error) {
      this.logger.error({ err: error }, 'Snapshot cycle failed; will retry on next interval');
    } finally {
      this.snapshotting = false;
    }
  }

  private snapshotFileName(): string {
    // Sortable-by-name timestamp (ISO-ish, colons stripped for filesystem
    // safety) so lexicographic sort == chronological sort in
    // pruneOldSnapshots() without needing to stat() every file.
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    return `${this.cfg.filePrefix}-${ts}.db`;
  }

  private async takeSnapshot(): Promise<void> {
    await this.fsOps.mkdir(this.cfg.snapshotDir);
    const destPath = path.join(this.cfg.snapshotDir, this.snapshotFileName());
    this.logger.debug({ destPath }, 'Taking local snapshot');
    await this.backupFn(this.db, destPath);
    this.logger.info({ destPath }, 'Local snapshot complete');
  }

  private async pruneOldSnapshots(): Promise<void> {
    const entries = await this.fsOps.readdir(this.cfg.snapshotDir);
    const snapshots = entries
      .filter((name) => name.startsWith(this.cfg.filePrefix) && name.endsWith('.db'))
      .sort(); // filenames are chronologically sortable, see snapshotFileName()

    const excess = snapshots.length - this.cfg.retentionCount;
    if (excess <= 0) return;

    const toDelete = snapshots.slice(0, excess);
    for (const name of toDelete) {
      const filePath = path.join(this.cfg.snapshotDir, name);
      try {
        await this.fsOps.unlink(filePath);
        this.logger.debug({ filePath }, 'Pruned old snapshot');
      } catch (error) {
        this.logger.warn({ err: error, filePath }, 'Failed to prune old snapshot; continuing');
      }
    }
  }
}
