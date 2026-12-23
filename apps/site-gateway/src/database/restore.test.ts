import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RestoreError, assertNotInUse, restoreDatabase } from './restore.js';
import { SCHEMA_VERSION } from './migrate.js';
import { runRestoreCli } from './restore-cli.js';
import {
  corruptMidFile,
  countRows,
  insertPair,
  makeTempDir,
  openGatewayDb,
  removeDir,
} from '../test-support/real-db.js';

/** Restore against REAL files: a live DB, real backups, a real second connection for the lock. */

async function restoreError(fn: () => unknown): Promise<RestoreError> {
  try {
    await fn();
  } catch (e) {
    expect(e).toBeInstanceOf(RestoreError);
    return e as RestoreError;
  }
  throw new Error('restore did not throw');
}

describe('restoreDatabase', () => {
  let dir: string;
  let target: string;
  let backup: string;
  let live: Database.Database | null;

  /** A backup holding 5 pairs; the live DB afterwards holds 12 (so the two are distinguishable). */
  async function seed(bulkRows = 3000): Promise<void> {
    const src = openGatewayDb(path.join(dir, 'source.db'), bulkRows);
    for (let i = 0; i < 5; i++) insertPair(src);
    await src.backup(backup);
    src.close();
    live = openGatewayDb(target, 10);
    for (let i = 0; i < 12; i++) insertPair(live);
    live.close();
    live = null;
  }

  const leftovers = () => fs.readdirSync(dir).sort();
  const bakFiles = () => leftovers().filter((n) => n.includes('.bak'));

  beforeEach(() => {
    dir = makeTempDir();
    target = path.join(dir, 'site-gateway.db');
    backup = path.join(dir, 'backup.db');
    live = null;
  });

  afterEach(() => {
    if (live?.open) live.close();
    removeDir(dir);
  });

  it('puts the backup in place and keeps the replaced database as a timestamped .bak', async () => {
    await seed();

    const result = await restoreDatabase({
      backupPath: backup,
      targetPath: target,
      now: () => new Date('2026-12-23T10:20:30.456Z'),
    });

    expect(countRows(target, 'backup_pair')).toBe(5);
    expect(result.keptAs).toBe(`${target}.2026-12-23T10-20-30-456Z.bak`);
    expect(bakFiles()).toEqual(['site-gateway.db.2026-12-23T10-20-30-456Z.bak']);
    expect(countRows(result.keptAs!, 'backup_pair')).toBe(12); // old data survived, every row
    // The backup file itself is a copy, not consumed; no half-restored temp file is left.
    expect(fs.existsSync(backup)).toBe(true);
    expect(leftovers().filter((n) => n.includes('restore-tmp'))).toEqual([]);
    // The restored file is a usable gateway database: no stale WAL next to it.
    expect(fs.existsSync(`${target}-wal`)).toBe(false);
  });

  it('restores into a data dir with no database yet (nothing to keep)', async () => {
    await seed();
    fs.rmSync(target);

    const result = await restoreDatabase({ backupPath: backup, targetPath: target });

    expect(result.keptAs).toBeNull();
    expect(countRows(target, 'backup_pair')).toBe(5);
  });

  it('refuses a corrupted backup and leaves the live database untouched', async () => {
    await seed(6000);
    corruptMidFile(backup);
    // Control: it still opens, so only the integrity check can reject it.
    const c = new Database(backup);
    expect(() => c.prepare('SELECT MAX(version) FROM schema_version').get()).not.toThrow();
    c.close();
    const before = fs.readFileSync(target);

    const err = await restoreError(() =>
      restoreDatabase({ backupPath: backup, targetPath: target })
    );

    expect(err.code).toBe('BACKUP_CORRUPT');
    expect(fs.readFileSync(target).equals(before)).toBe(true);
    expect(bakFiles()).toEqual([]);
    expect(leftovers().filter((n) => n.includes('restore-tmp'))).toEqual([]);
  });

  it.each([
    ['an empty file', () => ''],
    ['a file that is not a database', () => 'this is definitely not sqlite, '.repeat(200)],
  ])('refuses %s as a backup', async (_label, content) => {
    await seed(10);
    fs.writeFileSync(backup, content());

    const err = await restoreError(() =>
      restoreDatabase({ backupPath: backup, targetPath: target })
    );

    expect(err.code).toMatch(/^BACKUP_(CORRUPT|INVALID)$/);
    expect(countRows(target, 'backup_pair')).toBe(12);
    expect(bakFiles()).toEqual([]);
  });

  it('refuses a missing backup file', async () => {
    await seed(10);
    const err = await restoreError(() =>
      restoreDatabase({ backupPath: path.join(dir, 'nope.db'), targetPath: target })
    );
    expect(err.code).toBe('BACKUP_MISSING');
  });

  it('refuses a backup written by a NEWER gateway (schema version above the supported one)', async () => {
    await seed(10);
    const b = new Database(backup);
    b.prepare('UPDATE schema_version SET version = ?').run(SCHEMA_VERSION + 1);
    b.close();

    const err = await restoreError(() =>
      restoreDatabase({ backupPath: backup, targetPath: target })
    );

    expect(err.code).toBe('BACKUP_TOO_NEW');
    expect(countRows(target, 'backup_pair')).toBe(12);
  });

  it('accepts a backup from an OLDER schema version (the next boot migrates it)', async () => {
    await seed(10);
    const b = new Database(backup);
    b.prepare('UPDATE schema_version SET version = ?').run(SCHEMA_VERSION - 1);
    b.close();

    await restoreDatabase({ backupPath: backup, targetPath: target });

    expect(countRows(target, 'backup_pair')).toBe(5);
  });

  it('refuses a database with no schema version row or without the core tables', async () => {
    await seed(10);
    // A perfectly healthy SQLite file that is simply not a gateway database.
    const other = new Database(backup);
    other.exec('DELETE FROM schema_version');
    other.close();
    expect(
      (await restoreError(() => restoreDatabase({ backupPath: backup, targetPath: target }))).code
    ).toBe('BACKUP_INVALID');

    const foreign = path.join(dir, 'foreign.db');
    const f = new Database(foreign);
    f.exec(
      'CREATE TABLE schema_version (version INTEGER PRIMARY KEY); INSERT INTO schema_version VALUES (1);'
    );
    f.close();
    expect(
      (await restoreError(() => restoreDatabase({ backupPath: foreign, targetPath: target }))).code
    ).toBe('BACKUP_INVALID');
    expect(countRows(target, 'backup_pair')).toBe(12);
    expect(bakFiles()).toEqual([]);
  });

  it('refuses to overwrite a database another connection has open, even an idle one', async () => {
    await seed(10);
    // The gateway's normal state: connected, WAL mode, no transaction in flight.
    const gateway = new Database(target);
    gateway.pragma('journal_mode = WAL');
    gateway.prepare('SELECT COUNT(*) FROM backup_pair').get();

    const err = await restoreError(() =>
      restoreDatabase({ backupPath: backup, targetPath: target })
    );

    expect(err.code).toBe('TARGET_IN_USE');
    expect(countRows(target, 'backup_pair')).toBe(12);
    expect(bakFiles()).toEqual([]);
    expect(leftovers().filter((n) => n.includes('restore-tmp'))).toEqual([]);

    gateway.close(); // the operator stops the gateway; the same call now succeeds
    await restoreDatabase({ backupPath: backup, targetPath: target });
    expect(countRows(target, 'backup_pair')).toBe(5);
  });

  it('keeps committed rows that only existed in the old WAL, and leaves no stale WAL behind', async () => {
    await seed(10);
    // A crashed gateway leaves its WAL beside the DB. Hand the target one with real, uncheckpointed
    // commits by copying the files while a connection is still open.
    const crashed = openGatewayDb(path.join(dir, 'crashed.db'), 10);
    for (let i = 0; i < 7; i++) insertPair(crashed);
    fs.copyFileSync(path.join(dir, 'crashed.db'), target);
    fs.copyFileSync(path.join(dir, 'crashed.db-wal'), `${target}-wal`);
    crashed.close();
    expect(fs.statSync(`${target}-wal`).size).toBeGreaterThan(0);

    const result = await restoreDatabase({ backupPath: backup, targetPath: target });

    expect(fs.existsSync(`${target}-wal`)).toBe(false);
    expect(fs.existsSync(`${target}-shm`)).toBe(false);
    expect(countRows(target, 'backup_pair')).toBe(5);
    expect(countRows(result.keptAs!, 'backup_pair')).toBe(7); // the WAL rows are in the .bak
  });

  it('the lock probe alone (POSIX renames open files, so the rename is no safety net there): busy while an idle connection exists, free after', async () => {
    await seed(10);
    const gateway = new Database(target);
    gateway.pragma('journal_mode = WAL');
    gateway.prepare('SELECT COUNT(*) FROM backup_pair').get();

    expect(() => assertNotInUse(target)).toThrowError(
      expect.objectContaining({ code: 'TARGET_IN_USE' })
    );

    gateway.close();
    expect(() => assertNotInUse(target)).not.toThrow();
  });

  it('CLI: usage error is exit 2, a refused backup is exit 1, a good one is exit 0 and prints the .bak', async () => {
    await seed(10);
    const lines: string[] = [];
    const out = (l: string) => lines.push(l);
    expect(runRestoreCli([], {}, out)).toBe(2);
    expect(runRestoreCli([path.join(dir, 'nope.db'), '--target', target], {}, out)).toBe(1);
    expect(lines.join('\n')).toContain('BACKUP_MISSING');
    expect(countRows(target, 'backup_pair')).toBe(12);

    expect(runRestoreCli(['--', backup, '--target', target], {}, out)).toBe(0);
    expect(countRows(target, 'backup_pair')).toBe(5);
    expect(lines.join('\n')).toMatch(/\.bak/);
  });
});
