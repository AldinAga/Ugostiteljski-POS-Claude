import Database from 'better-sqlite3';
import fs from 'node:fs';
import { integrityCheck } from './integrity.js';
import { SCHEMA_VERSION } from './migrate.js';

/**
 * Offline restore of the gateway database from a snapshot (components/snapshot-worker.ts).
 * Run by the operator through `pnpm db:restore` with the gateway STOPPED -- never an HTTP route:
 * swapping the file under a running gateway is how rows get lost.
 *
 * Order of events, each step able to stop the whole thing before the next one touches the live
 * database:
 *   1. copy the backup next to the target and judge the COPY (the backup file is never opened
 *      for writing, and the check runs on the very bytes that will be swapped in);
 *   2. prove nobody else has the live database open;
 *   3. move the live database (and its -wal/-shm) aside as a timestamped .bak -- never deleted;
 *   4. move the verified copy into place; if that fails, move the .bak back.
 */

export type RestoreErrorCode =
  | 'BACKUP_MISSING'
  | 'BACKUP_CORRUPT'
  | 'BACKUP_INVALID'
  | 'BACKUP_TOO_NEW'
  | 'TARGET_IN_USE'
  | 'RESTORE_FAILED';

export class RestoreError extends Error {
  constructor(
    readonly code: RestoreErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'RestoreError';
  }
}

/**
 * Tables every gateway database has had since the early schema versions. A healthy SQLite file
 * without them (an empty file, someone else's database) is not a gateway backup.
 */
const CORE_TABLES = ['schema_version', 'outbox', 'inbox', 'device', 'local_config', 'local_orders'];

export interface RestoreOptions {
  backupPath: string;
  targetPath: string;
  now?: () => Date;
}

export interface RestoreResult {
  /** Where the replaced database went; null when there was none to replace. */
  keptAs: string | null;
}

function removeIfPresent(file: string): void {
  fs.rmSync(file, { force: true });
}

/** The backup's schema must be one this build can run: integer 1..SCHEMA_VERSION plus core tables. */
function checkSchema(file: string): void {
  let db: Database.Database | null = null;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    const tables = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name)
    );
    const missing = CORE_TABLES.filter((t) => !tables.has(t));
    if (missing.length > 0) {
      throw new RestoreError(
        'BACKUP_INVALID',
        `Ovo nije kopija baze gateway-a: nedostaju tabele (${missing.join(', ')}).`
      );
    }
    const row = db.prepare('SELECT MAX(version) AS version FROM schema_version').get() as {
      version: number | null;
    };
    // null/0/non-integer must not slip through a plain `<=` (null <= 30 is true in JS).
    if (!Number.isInteger(row.version) || (row.version as number) < 1) {
      throw new RestoreError('BACKUP_INVALID', 'Kopija nema ispravnu verziju šeme baze.');
    }
    if ((row.version as number) > SCHEMA_VERSION) {
      throw new RestoreError(
        'BACKUP_TOO_NEW',
        `Kopiju je napravila novija verzija gateway-a (šema ${row.version}, ova verzija zna do ${SCHEMA_VERSION}). Prvo instalirajte noviju verziju.`
      );
    }
  } catch (err) {
    if (err instanceof RestoreError) throw err;
    throw new RestoreError('BACKUP_INVALID', 'Kopija se ne može pročitati kao baza gateway-a.');
  } finally {
    db?.close();
  }
}

/**
 * Throws TARGET_IN_USE unless this process alone can open the database. An exclusive-locking
 * connection needs the file lock that every other open connection (idle ones included, WAL or
 * not) holds shared, so any other open handle makes it busy. Anything else we cannot confirm is
 * also "in use". The one exception is a file SQLite calls damaged: that is exactly the database
 * somebody wants to replace, and the rename in step 3 still fails on Windows while it is open.
 */
export function assertNotInUse(target: string): void {
  let probe: Database.Database | null = null;
  try {
    probe = new Database(target, { fileMustExist: true, timeout: 0 });
    probe.pragma('locking_mode = EXCLUSIVE');
    probe.prepare('SELECT COUNT(*) FROM sqlite_master').get();
    // Folds a crashed gateway's committed WAL rows into the main file, so the .bak is complete.
    probe.pragma('wal_checkpoint(TRUNCATE)');
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'SQLITE_NOTADB' || code === 'SQLITE_CORRUPT') return;
    throw new RestoreError(
      'TARGET_IN_USE',
      'Baza je otvorena ili se ne može zaključati. Zaustavite gateway pa pokušajte ponovo.'
    );
  } finally {
    try {
      probe?.close();
    } catch {
      /* closing a probe that never opened properly */
    }
  }
}

export function restoreDatabase(opts: RestoreOptions): RestoreResult {
  const { backupPath, targetPath } = opts;
  const now = opts.now ?? (() => new Date());

  if (!fs.existsSync(backupPath) || !fs.statSync(backupPath).isFile()) {
    throw new RestoreError('BACKUP_MISSING', 'Fajl kopije ne postoji.');
  }

  // 1. Judge a copy sitting next to the target (same volume, so the final rename is atomic).
  const tmp = `${targetPath}.restore-tmp`;
  const dropTmp = () => {
    for (const s of ['', '-wal', '-shm']) removeIfPresent(`${tmp}${s}`);
  };
  try {
    dropTmp();
    fs.copyFileSync(backupPath, tmp);
    const integrity = integrityCheck(tmp);
    if (!integrity.ok) {
      throw new RestoreError(
        'BACKUP_CORRUPT',
        'Kopija nije prošla proveru ispravnosti; baza nije dirana.'
      );
    }
    checkSchema(tmp);
    // Our own check may have left a -wal/-shm beside the temp copy; they must not travel along.
    removeIfPresent(`${tmp}-wal`);
    removeIfPresent(`${tmp}-shm`);

    let keptAs: string | null = null;
    const hadMain = fs.existsSync(targetPath);
    // Files moved aside so far, so a failure at any later step can put every one of them back.
    const moved: Array<{ from: string; to: string }> = [];
    const putBack = () => {
      for (const m of moved.reverse()) {
        if (fs.existsSync(m.to)) fs.renameSync(m.to, m.from);
      }
    };

    if (hadMain) {
      // 2. Nobody else may have it open.
      assertNotInUse(targetPath);
    }
    const stamp = now().toISOString().replace(/[:.]/g, '-');
    const bak = `${targetPath}.${stamp}.bak`;
    if (hadMain || fs.existsSync(`${targetPath}-wal`) || fs.existsSync(`${targetPath}-shm`)) {
      // 3. Keep it: main file first (fails while another process holds it open on Windows),
      // then its WAL/SHM so no committed row is separated from its file. A -wal/-shm left behind
      // WITHOUT a main file (a crashed gateway, a deleted database) is moved aside too: SQLite
      // would otherwise apply that old log to the database restored below.
      if (hadMain && fs.existsSync(bak)) {
        throw new RestoreError('RESTORE_FAILED', 'Rezervni fajl za staru bazu već postoji.');
      }
      if (hadMain) {
        try {
          fs.renameSync(targetPath, bak);
        } catch {
          throw new RestoreError(
            'TARGET_IN_USE',
            'Bazu nije moguće premestiti jer je neko drugi koristi. Zaustavite gateway.'
          );
        }
        moved.push({ from: targetPath, to: bak });
        keptAs = bak;
      }
      for (const s of ['-wal', '-shm']) {
        if (!fs.existsSync(`${targetPath}${s}`)) continue;
        try {
          fs.renameSync(`${targetPath}${s}`, `${bak}${s}`);
          moved.push({ from: `${targetPath}${s}`, to: `${bak}${s}` });
        } catch {
          // The old database must not be left half moved: the next start would create an empty one.
          putBack();
          throw new RestoreError(
            'RESTORE_FAILED',
            'Prateće fajlove stare baze nije moguće premestiti; stara baza je vraćena.'
          );
        }
      }
    }

    // 4. Put the verified copy in place; on failure hand the old database back.
    try {
      fs.renameSync(tmp, targetPath);
    } catch {
      putBack();
      throw new RestoreError(
        'RESTORE_FAILED',
        'Kopiju nije moguće postaviti; stara baza je vraćena.'
      );
    }
    return { keptAs };
  } finally {
    dropTmp();
  }
}
