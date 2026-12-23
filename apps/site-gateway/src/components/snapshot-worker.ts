import type Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import type { Logger } from '../core/logger.js';
import { inFlightWork } from '../core/in-flight.js';
import { integrityCheck } from '../database/integrity.js';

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

/** Injectable for the same reason as BackupFn; the default opens the file on its own handle. */
export type VerifyFn = (file: string) => { ok: boolean; detail: string };

export type BackupFailureCode = 'BACKUP_FAILED' | 'INTEGRITY_FAILED';

/** What one run did. `ALREADY_RUNNING` is a refusal, not a failure: it records nothing. */
export type BackupResult =
  { ok: true; file: string } | { ok: false; code: BackupFailureCode | 'ALREADY_RUNNING' };

/**
 * For /health and the admin route. `lastBackupAt` is the last SUCCESSFUL backup (never moved by
 * a failure); `lastBackupAttemptAt`/`lastBackupOk` describe the last attempt. The error is a
 * fixed Serbian sentence per code: the raw error (it carries paths) only goes to the log.
 */
export interface BackupStatus {
  lastBackupAt: string | null;
  lastBackupAttemptAt: string | null;
  lastBackupOk: boolean | null;
  lastBackupCode: BackupFailureCode | null;
  lastBackupError: string | null;
}

const FAILURE_TEXT: Record<BackupFailureCode, string> = {
  BACKUP_FAILED:
    'Rezervna kopija baze nije napravljena. Proverite slobodan prostor i dozvole nad folderom za kopije.',
  INTEGRITY_FAILED:
    'Rezervna kopija baze nije prošla proveru ispravnosti i obrisana je. Prethodne kopije su ostale.',
};

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
  private verifyFn: VerifyFn;
  private lastStatus: BackupStatus = {
    lastBackupAt: null,
    lastBackupAttemptAt: null,
    lastBackupOk: null,
    lastBackupCode: null,
    lastBackupError: null,
  };

  constructor(
    db: Database.Database,
    logger: Logger,
    config: SnapshotWorkerConfig,
    backupFn: BackupFn = defaultBackupFn,
    fsOps: SnapshotFsOps = defaultFsOps,
    verifyFn: VerifyFn = integrityCheck
  ) {
    this.db = db;
    this.logger = logger;
    this.backupFn = backupFn;
    this.fsOps = fsOps;
    this.verifyFn = verifyFn;
    this.cfg = {
      snapshotDir: config.snapshotDir,
      intervalMs: config.intervalMs ?? DEFAULTS.intervalMs,
      // Never below 1: a 0 or negative setting would make retention delete the backup just taken.
      retentionCount: Math.max(1, config.retentionCount ?? DEFAULTS.retentionCount),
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
   * Public, awaitable single snapshot cycle — used by start()'s timer, by the
   * admin "back up now" route and by tests. Never throws: a failed attempt is
   * logged, recorded in status() and returned as `ok: false`, so it can never
   * crash the gateway process or block the next scheduled attempt, and a
   * caller can never mistake it for a success.
   */
  async snapshotOnce(): Promise<BackupResult> {
    // A run already in flight is refused out loud (and records nothing), so a manual trigger
    // never reports success for a backup it did not take.
    if (this.snapshotting) return { ok: false, code: 'ALREADY_RUNNING' };
    this.snapshotting = true;
    try {
      const result = await this.takeSnapshot();
      // Pruning only follows a good backup: while the disk is failing, the older recovery points
      // are all there is, and they must not be eaten to make room for nothing.
      if (result.ok) await this.pruneOldSnapshots(path.basename(result.file));
      return result;
    } catch (error) {
      // takeSnapshot and the prune handle their own errors; this is a bug, never "fine".
      this.logger.error({ err: error }, 'Snapshot cycle failed; will retry on next interval');
      return this.recordFailure('BACKUP_FAILED', new Date().toISOString());
    } finally {
      this.snapshotting = false;
    }
  }

  status(): BackupStatus {
    return { ...this.lastStatus };
  }

  private recordFailure(code: BackupFailureCode, attemptAt: string): BackupResult {
    this.lastStatus = {
      ...this.lastStatus,
      lastBackupAttemptAt: attemptAt,
      lastBackupOk: false,
      lastBackupCode: code,
      lastBackupError: FAILURE_TEXT[code],
    };
    return { ok: false, code };
  }

  private snapshotFileName(): string {
    // Sortable-by-name timestamp (ISO-ish, colons stripped for filesystem
    // safety) so lexicographic sort == chronological sort in
    // pruneOldSnapshots() without needing to stat() every file.
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    return `${this.cfg.filePrefix}-${ts}.db`;
  }

  /** Deletes our own file, best effort: a failed delete is logged, never thrown over the real error. */
  private async discard(destPath: string): Promise<void> {
    // The -wal/-shm are what the integrity check leaves behind on a file it could not close cleanly.
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        await this.fsOps.unlink(`${destPath}${suffix}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT' || /ENOENT/.test(String(error))) {
          continue; // nothing was written
        }
        this.logger.warn({ err: error, destPath }, 'Could not delete a failed snapshot file');
      }
    }
  }

  private async takeSnapshot(): Promise<BackupResult> {
    const attemptAt = new Date().toISOString();
    const destPath = path.join(this.cfg.snapshotDir, this.snapshotFileName());
    try {
      await this.fsOps.mkdir(this.cfg.snapshotDir);
      this.logger.debug({ destPath }, 'Taking local snapshot');
      await this.backupFn(this.db, destPath);
    } catch (error) {
      this.logger.error(
        { err: error, destPath },
        'Local snapshot failed; will retry on next interval'
      );
      await this.discard(destPath); // a half-written file must not pass for a recovery point
      return this.recordFailure('BACKUP_FAILED', attemptAt);
    }

    // The copy is only a backup once SQLite agrees it is a sound database. A file that is not is
    // deleted and reported as a failure, never left behind to be restored from in an emergency.
    let verdict: { ok: boolean; detail: string };
    try {
      verdict = this.verifyFn(destPath);
    } catch (error) {
      verdict = { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
    if (!verdict.ok) {
      this.logger.error(
        { destPath, detail: verdict.detail },
        'Local snapshot failed the integrity check and was deleted'
      );
      await this.discard(destPath);
      return this.recordFailure('INTEGRITY_FAILED', attemptAt);
    }

    this.logger.info({ destPath }, 'Local snapshot complete');
    this.lastStatus = {
      lastBackupAt: attemptAt,
      lastBackupAttemptAt: attemptAt,
      lastBackupOk: true,
      lastBackupCode: null,
      lastBackupError: null,
    };
    return { ok: true, file: destPath };
  }

  /** Only files that carry the exact name this worker gives its own snapshots are ever listed. */
  private get ownName(): RegExp {
    return new RegExp(
      `^${escapeRegExp(this.cfg.filePrefix)}-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z\\.db$`
    );
  }

  private async pruneOldSnapshots(keepName: string): Promise<void> {
    let entries: string[];
    try {
      entries = await this.fsOps.readdir(this.cfg.snapshotDir);
    } catch (error) {
      this.logger.warn({ err: error }, 'Could not list old snapshots to prune; continuing');
      return;
    }
    const own = this.ownName;
    const snapshots = entries.filter((name) => own.test(name)).sort(); // chronological, see snapshotFileName()

    const excess = snapshots.length - this.cfg.retentionCount;
    if (excess <= 0) return;

    // The copy this very run just took is never a candidate. Names sort by the wall clock, so
    // after the clock was set back the new copy sorts FIRST and would be deleted at once while
    // the run reports success. Copies stamped LATER than the new one come from a clock that ran
    // ahead: they go first (oldest of them first), otherwise they would outlive every real copy
    // and the retention count would shrink to one real recovery point. Then the oldest real ones.
    const others = snapshots.filter((name) => name !== keepName);
    const ahead = others.filter((name) => name > keepName);
    const behind = others.filter((name) => name < keepName);
    const toDelete = [...ahead, ...behind].slice(0, excess);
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
