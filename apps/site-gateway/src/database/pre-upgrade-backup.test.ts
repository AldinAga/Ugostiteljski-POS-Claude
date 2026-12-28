import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase } from './connection.js';
import { SCHEMA_VERSION, runMigrations } from './migrate.js';
import { restoreDatabase } from './restore.js';
import { PreUpgradeBackupError, backupBeforeMigration } from './pre-upgrade-backup.js';

/**
 * A real SQLite file in a real folder: the copy, its check and the manual restore are exactly
 * what runs on the owner's machine; only the version number is turned back to play "an older build".
 */

const OLD = SCHEMA_VERSION - 1;

describe('database copy before an upgrade', () => {
  let dir: string;
  let dbPath: string;
  let paths: { backupDir: string };
  const config = () => ({ filename: dbPath, wal: true }) as any;

  const version = (file: string) => {
    const db = new Database(file, { readonly: true });
    try {
      return (db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v;
    } finally {
      db.close();
    }
  };
  const note = (file: string, value: string) => {
    const db = new Database(file);
    try {
      db.prepare(
        `INSERT INTO local_config (key, value) VALUES ('upgrade-note', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ).run(value);
    } finally {
      db.close();
    }
  };
  const readNote = (file: string) => {
    const db = new Database(file, { readonly: true });
    try {
      return (
        db.prepare("SELECT value FROM local_config WHERE key = 'upgrade-note'").get() as
          { value: string } | undefined
      )?.value;
    } finally {
      db.close();
    }
  };
  const copies = () =>
    fs.existsSync(paths.backupDir) && fs.statSync(paths.backupDir).isDirectory()
      ? fs.readdirSync(paths.backupDir).map((n) => path.join(paths.backupDir, n))
      : [];
  /** A gateway database as the previous build left it: data in it, schema one version behind. */
  const makeOldDatabase = () => {
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    runMigrations(db);
    db.prepare('DELETE FROM schema_version').run();
    db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(OLD);
    db.close();
    note(dbPath, 'before');
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pre-upgrade-'));
    dbPath = path.join(dir, 'site-gateway.db');
    paths = {
      backupDir: path.join(dir, 'pre-upgrade'),
    };
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('an older database is copied (and the copy checked) before the schema changes', () => {
    makeOldDatabase();
    const db = createDatabase(config(), paths);
    db.close();

    const [copy] = copies();
    expect(path.basename(copy!)).toMatch(
      new RegExp(`^site-gateway-v${OLD}-to-v${SCHEMA_VERSION}-`)
    );
    // The copy is the database as it was: old schema, old data. The live one has moved on.
    expect(version(copy!)).toBe(OLD);
    expect(readNote(copy!)).toBe('before');
    expect(version(dbPath)).toBe(SCHEMA_VERSION);
  });

  it('a new database, or one already at this schema, makes no copy', () => {
    createDatabase(config(), paths).close();
    createDatabase(config(), paths).close();
    expect(copies()).toEqual([]);
  });

  it('no copy, no migration: when the copy cannot be made the database is left untouched', () => {
    makeOldDatabase();
    // A FILE where the backup folder must be: mkdir fails the way a full or read-only disk would.
    fs.writeFileSync(paths.backupDir, 'in the way');

    expect(() => createDatabase(config(), paths)).toThrow(PreUpgradeBackupError);
    expect(version(dbPath)).toBe(OLD);
    expect(readNote(dbPath)).toBe('before');
    expect(copies()).toEqual([]);
  });

  it('a stray file in the copy folder is never mistaken for the copy', () => {
    makeOldDatabase();
    const stub = path.join(paths.backupDir, 'site-gateway-v0-to-v0-x.db');
    fs.mkdirSync(paths.backupDir, { recursive: true });
    fs.writeFileSync(stub, 'not a database');
    createDatabase(config(), paths).close();
    const real = copies().filter((c) => c !== stub);
    expect(real).toHaveLength(1);
    const copy = real[0]!;
    expect(version(copy!)).toBe(OLD);
  });

  it('a copy that fails its check is deleted, and the caller is told not to migrate', () => {
    makeOldDatabase();
    const db = new Database(dbPath);
    expect(() =>
      backupBeforeMigration(db, dbPath, paths, undefined, () => ({
        ok: false,
        detail: 'page 3 torn',
      }))
    ).toThrow(PreUpgradeBackupError);
    db.close();
    expect(fs.readdirSync(paths.backupDir)).toEqual([]);
    expect(version(dbPath)).toBe(OLD);
  });

  it('the copy is what the manual restore (pnpm db:restore) puts back: old schema, old data, new database kept aside', () => {
    makeOldDatabase();
    createDatabase(config(), paths).close();
    note(dbPath, 'after');
    restoreDatabase({ backupPath: copies()[0]!, targetPath: dbPath });
    expect(version(dbPath)).toBe(OLD);
    expect(readNote(dbPath)).toBe('before');
    const kept = fs.readdirSync(dir).filter((n) => n.endsWith('.bak'));
    expect(kept).toHaveLength(1);
    expect(readNote(path.join(dir, kept[0]!))).toBe('after');
  });

  it('only the newest three copies are kept', () => {
    makeOldDatabase();
    const db = new Database(dbPath);
    const stamps = [1, 2, 3, 4, 5].map((i) => new Date(Date.UTC(2026, 11, i)));
    for (const at of stamps) backupBeforeMigration(db, dbPath, paths, () => at);
    db.close();
    expect(fs.readdirSync(paths.backupDir)).toHaveLength(3);
  });
});
