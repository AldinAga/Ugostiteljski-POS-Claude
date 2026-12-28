import type Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { integrityCheck } from './integrity.js';
import { SCHEMA_VERSION } from './migrate.js';

/**
 * A checked copy of the database taken right before a start that has to change its schema (a
 * Setup.exe upgrade or a self-update).
 *
 * Without a good copy the migration does not run at all: a real restaurant's database is changed
 * only when there is a way back. The way back is manual and deliberate (`pnpm db:restore`, see the
 * README): nothing here restores by itself, because a restore throws away everything written
 * after the copy, and only a person can judge whether that is acceptable.
 */

export interface PreUpgradePaths {
  /** Folder for the copies (next to the live database, so the same disk and the same ACL). */
  backupDir: string;
}

export class PreUpgradeBackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PreUpgradeBackupError';
  }
}

/** Newest copies kept; each is a full database, so this is a disk-space decision. */
const KEEP = 3;
const COPY_NAME = /^site-gateway-v\d+-to-v\d+-.+\.db$/;

function currentVersion(db: Database.Database): number {
  const has = db
    .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'")
    .get();
  if (!has) return 0;
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as {
    v: number | null;
  };
  return row.v ?? 0;
}

/**
 * Returns the copy's path when one was made, null when none is needed (a brand-new database, one
 * already at this build's schema, or an in-memory one). Throws PreUpgradeBackupError when a copy
 * was needed and could not be made or did not verify: the caller must not migrate then.
 */
export function backupBeforeMigration(
  db: Database.Database,
  dbPath: string,
  paths: PreUpgradePaths,
  now: () => Date = () => new Date(),
  // Injectable so a copy that fails its check can be tested without corrupting a file by hand.
  verify: (file: string) => { ok: boolean; detail: string } = integrityCheck
): string | null {
  if (dbPath === ':memory:' || dbPath === '') return null;
  const from = currentVersion(db);
  if (from === 0 || from >= SCHEMA_VERSION) return null;

  const stamp = now().toISOString().replace(/[:.]/g, '-');
  const file = path.join(
    paths.backupDir,
    `site-gateway-v${from}-to-v${SCHEMA_VERSION}-${stamp}.db`
  );
  try {
    fs.mkdirSync(paths.backupDir, { recursive: true });
    fs.rmSync(file, { force: true });
    // VACUUM INTO is SQLite's own consistent copy of a live (WAL) database and, unlike
    // db.backup(), is synchronous: this runs before the server exists, inside createDatabase.
    db.prepare('VACUUM INTO ?').run(file);
    const check = verify(file);
    if (!check.ok) throw new Error(`integrity_check: ${check.detail}`);
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw new PreUpgradeBackupError(
      `Rezervna kopija baze pre nadogradnje nije napravljena (${err instanceof Error ? err.message : String(err)}); baza nije menjana. Proverite slobodan prostor na disku.`
    );
  }

  const old = fs
    .readdirSync(paths.backupDir)
    .filter((n) => COPY_NAME.test(n) && path.join(paths.backupDir, n) !== file)
    .sort()
    .reverse()
    .slice(KEEP - 1);
  for (const n of old) {
    try {
      fs.rmSync(path.join(paths.backupDir, n), { force: true });
    } catch {
      // An old copy another process holds (antivirus, a backup agent) must not fail the start.
    }
  }
  return file;
}
