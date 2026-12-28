import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runMigrations, SCHEMA_VERSION } from './migrate.js';

/**
 * A gateway installed from an older Setup keeps its database; the new Setup's dist must lift it to
 * SCHEMA_VERSION without losing what is in it. A new database never runs the ALTER steps, so the
 * migration tests that start empty cannot see a broken one. The fixture is the real schema.sql of
 * the commit that introduced v30 (installer/fixtures/schema-v30.sql); the installer's startup
 * smoke (installer/build.mjs) does the same against the built dist.
 */
const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../installer/fixtures/schema-v30.sql'
);

function v30Database(): Database.Database {
  const db = new Database(':memory:');
  db.exec(fs.readFileSync(fixture, 'utf8'));
  db.prepare('INSERT INTO schema_version (version) VALUES (30)').run();
  db.prepare("INSERT INTO local_config (key, value) VALUES ('kept', 'yes')").run();
  return db;
}

describe('a database left by a v30 gateway', () => {
  it('is lifted to SCHEMA_VERSION with one version row, its data and a sound file', () => {
    const db = v30Database();
    runMigrations(db);
    expect(db.prepare('SELECT MAX(version) AS v FROM schema_version').get()).toEqual({
      v: SCHEMA_VERSION,
    });
    expect(db.prepare('SELECT COUNT(*) AS n FROM schema_version').get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT value FROM local_config WHERE key = 'kept'").get()).toEqual({
      value: 'yes',
    });
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('runs a second time without changing anything', () => {
    const db = v30Database();
    runMigrations(db);
    const tables = () =>
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
    const before = tables();
    runMigrations(db);
    expect(tables()).toEqual(before);
  });
});
