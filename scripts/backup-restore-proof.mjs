#!/usr/bin/env node
/**
 * Backup/restore proof for the POS Postgres database and the uploads folder.
 *
 * What it does (and only this):
 *   1. pg_dump (custom format) of the source database into a scratch folder.
 *      The source is only read: the connection is forced read-only.
 *   2. pg_restore of that dump into a NEW database named pos_restore_proof_<ts>.
 *   3. Compares, per table, the exact row count and an md5 of the row contents
 *      between source and restored database.
 *   4. Copies the uploads folder into the scratch folder and compares a sha256
 *      tree checksum (relative paths + file bytes) before and after.
 *   5. Drops ONLY the databases it created and deletes ONLY its scratch folder.
 *
 * Needs no npm dependencies, only Node 18+ and the Postgres client tools
 * (pg_dump, pg_restore, psql) on PATH or in PG_BIN.
 *
 * Usage:
 *   node scripts/backup-restore-proof.mjs --admin-url=<url> --self-seed
 *   node scripts/backup-restore-proof.mjs --admin-url=<url> --source-db=<name> [--uploads-dir=<dir>]
 *
 *   --admin-url   server connection allowed to CREATE/DROP scratch databases.
 *                 The password may come from PGPASSWORD instead of the URL.
 *   --self-seed   build a small throwaway source database and uploads folder
 *                 first (own data, nothing existing is touched).
 *   --source-db   an existing database on that server to prove (read-only).
 *   --uploads-dir existing uploads folder to prove (read-only, it is copied).
 *   --scratch-root parent for the scratch folder (default: OS temp dir).
 *   --report-file write the JSON report here (must be outside the scratch dir).
 *
 * Exit code 0 only if every table and the uploads checksum match.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCRATCH_DB_PREFIX = 'pos_restore_proof_';

// ── pure helpers (unit tested) ─────────────────────────────────────────────

/** sha256 over sorted relative paths and file bytes; also returns file count. */
export function hashDir(dir) {
  const files = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  if (existsSync(dir)) walk(dir);
  files.sort();
  const h = createHash('sha256');
  for (const f of files) {
    h.update(relative(dir, f).split(sep).join('/'));
    h.update('\0');
    h.update(createHash('sha256').update(readFileSync(f)).digest());
  }
  return { sha256: h.digest('hex'), files: files.length };
}

/**
 * before/after: { "schema.table": { rows, md5 } }. Returns a list of human
 * readable differences; an empty list means identical.
 */
export function compareSnapshots(before, after) {
  const diffs = [];
  for (const t of Object.keys(before)) {
    if (!(t in after)) {
      diffs.push(`${t}: missing after restore`);
      continue;
    }
    if (before[t].rows !== after[t].rows)
      diffs.push(`${t}: rows ${before[t].rows} -> ${after[t].rows}`);
    if (before[t].md5 !== after[t].md5) diffs.push(`${t}: content md5 differs`);
  }
  for (const t of Object.keys(after)) {
    if (!(t in before)) diffs.push(`${t}: unexpected table after restore`);
  }
  return diffs;
}

export function pgEnvFromUrl(url, database) {
  const u = new URL(url);
  const env = {
    PGHOST: u.hostname,
    PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username),
    PGDATABASE: database ?? (u.pathname.replace(/^\//, '') || 'postgres'),
  };
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  return env;
}

const quoteIdent = (s) => `"${String(s).replace(/"/g, '""')}"`;

// ── process helpers ────────────────────────────────────────────────────────

function pgTool(name) {
  const bin = process.env.PG_BIN;
  if (bin) return join(bin, name);
  if (process.platform === 'win32') {
    const guess = `C:\\Program Files\\PostgreSQL\\16\\bin\\${name}.exe`;
    try {
      if (existsSync(guess) && !onPath(name)) return guess;
    } catch {
      /* fall through */
    }
  }
  return name;
}

function onPath(name) {
  try {
    execFileSync(name, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function toolsAvailable() {
  return ['pg_dump', 'pg_restore', 'psql'].every((t) => {
    try {
      execFileSync(pgTool(t), ['--version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  });
}

function run(tool, args, env, extra = {}, input) {
  return execFileSync(pgTool(tool), args, {
    // UTF8 explicitly: the Windows console code page would garble non-ASCII fixture text.
    env: { ...process.env, PGCLIENTENCODING: 'UTF8', ...env, ...extra },
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
  });
}

// SQL goes through stdin, not -c, so argv code pages cannot corrupt it.
const psql = (env, sql, extra) => run('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-At', '-f', '-'], env, extra, sql);

/** Read-only session: even a bug here cannot write to the source database. */
const READ_ONLY = { PGOPTIONS: '-c default_transaction_read_only=on' };

function snapshotTables(env) {
  const list = psql(
    env,
    `select schemaname || '.' || tablename from pg_tables
     where schemaname not in ('pg_catalog','information_schema')
       and schemaname not like 'pg_toast%' order by 1`,
    READ_ONLY,
  )
    .split(/\r?\n/) // psql on Windows ends lines with CRLF
    .filter(Boolean);
  const out = {};
  for (const full of list) {
    const [schema, ...rest] = full.split('.');
    const q = `${quoteIdent(schema)}.${quoteIdent(rest.join('.'))}`;
    // md5 over text form of every row, ordered by that text: column order is
    // preserved by pg_dump, so source and restore must agree exactly.
    const row = psql(
      env,
      `select count(*) || '|' || coalesce(md5(string_agg(t::text, '' order by t::text)), 'empty') from ${q} t`,
      READ_ONLY,
    ).trim();
    const [rows, md5] = row.split('|');
    out[full] = { rows: Number(rows), md5 };
  }
  return out;
}

// ── fixture for --self-seed ────────────────────────────────────────────────

function seedDatabase(env) {
  psql(
    env,
    `create schema audit;
     create table tenants (id serial primary key, name text not null);
     create table orders (id bigserial primary key, tenant_id int references tenants(id),
       total_minor bigint not null, note text, created_at timestamptz not null default now());
     create table audit.log (id serial primary key, payload jsonb not null);
     create table empty_table (id int);
     insert into tenants(name) select 'Lokal ' || g from generate_series(1,5) g;
     insert into orders(tenant_id,total_minor,note)
       select 1 + g % 5, g * 150, 'Račun ćevapi šđčćž ' || g from generate_series(1,500) g;
     insert into audit.log(payload) select jsonb_build_object('n', g) from generate_series(1,50) g;`,
  );
}

function seedUploads(dir) {
  for (const [sub, name] of [
    ['tenant-1/menu', 'a.jpg'],
    ['tenant-1/menu', 'b.png'],
    ['tenant-2', 'logo.webp'],
    ['', 'root.bin'],
  ]) {
    mkdirSync(join(dir, sub), { recursive: true });
    writeFileSync(join(dir, sub, name), randomBytes(2048));
  }
}

// ── the proof ──────────────────────────────────────────────────────────────

/**
 * @param {object} o
 * @param {string} o.adminUrl
 * @param {string} [o.sourceDb]   existing database (read-only); omit with selfSeed
 * @param {string} [o.uploadsDir] existing uploads folder (read-only)
 * @param {boolean} [o.selfSeed]
 * @param {string} [o.scratchRoot]
 * @param {(env:object)=>void} [o.afterRestore] test hook: mutate the restored DB
 */
export function runProof(o) {
  const log = o.log ?? ((m) => console.error(`[backup-restore-proof] ${m}`));
  if (!toolsAvailable())
    throw new Error('pg_dump, pg_restore and psql are required (PATH or PG_BIN)');
  if (!o.selfSeed && !o.sourceDb) throw new Error('give --source-db or --self-seed');

  const ts = new Date().toISOString().replace(/\D/g, '').slice(0, 14) + randomBytes(2).toString('hex');
  const scratch = mkdtempSync(join(resolve(o.scratchRoot ?? tmpdir()), `pos-restore-proof-${ts}-`));
  const admin = pgEnvFromUrl(o.adminUrl, 'postgres');
  const created = []; // databases this run created: the only ones it may drop
  const report = { startedAt: new Date().toISOString(), tables: {}, uploads: null, ok: false, problems: [] };

  try {
    let sourceDb = o.sourceDb;
    let uploadsSrc = o.uploadsDir;
    if (o.selfSeed) {
      sourceDb = `${SCRATCH_DB_PREFIX}src_${ts}`;
      psql(admin, `create database ${quoteIdent(sourceDb)}`);
      created.push(sourceDb);
      seedDatabase({ ...admin, PGDATABASE: sourceDb });
      uploadsSrc = join(scratch, 'uploads-source');
      mkdirSync(uploadsSrc);
      seedUploads(uploadsSrc);
      log(`seeded own source database ${sourceDb}`);
    }
    const srcEnv = { ...admin, PGDATABASE: sourceDb };
    report.sourceDb = sourceDb;

    // (c) before
    const before = snapshotTables(srcEnv);
    if (Object.keys(before).length === 0) throw new Error('source database has no tables: proof would be vacuous');
    const upBefore = uploadsSrc ? hashDir(uploadsSrc) : null;

    // (a) dump
    const dumpFile = join(scratch, 'source.dump');
    run('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--file', dumpFile], srcEnv, READ_ONLY);
    report.dumpBytes = statSync(dumpFile).size;
    log(`dumped ${sourceDb} (${report.dumpBytes} bytes)`);

    // (b) restore into a NEW database
    const target = `${SCRATCH_DB_PREFIX}${ts}`;
    if (target === sourceDb) throw new Error('refusing: target equals source');
    psql(admin, `create database ${quoteIdent(target)}`);
    created.push(target);
    const tgtEnv = { ...admin, PGDATABASE: target };
    run('pg_restore', ['--no-owner', '--no-privileges', '--exit-on-error', '--dbname', target, dumpFile], tgtEnv);
    report.restoredDb = target;
    o.afterRestore?.(tgtEnv);

    // (c) after
    const after = snapshotTables(tgtEnv);
    report.tables = Object.fromEntries(
      Object.keys(before).map((t) => [t, { before: before[t], after: after[t] ?? null }]),
    );
    report.problems.push(...compareSnapshots(before, after));

    if (uploadsSrc) {
      const copy = join(scratch, 'uploads-restored');
      cpSync(uploadsSrc, copy, { recursive: true });
      const upAfter = hashDir(copy);
      report.uploads = { before: upBefore, after: upAfter };
      if (upBefore.sha256 !== upAfter.sha256 || upBefore.files !== upAfter.files)
        report.problems.push('uploads: checksum or file count differs');
      if (upBefore.files === 0) report.problems.push('uploads: source folder has no files (nothing proven)');
    }
    report.ok = report.problems.length === 0;
  } catch (e) {
    report.problems.push(`error: ${e.message}`);
  } finally {
    // (d) remove only what this run created
    for (const db of created.reverse()) {
      if (!db.startsWith(SCRATCH_DB_PREFIX)) continue; // belt and braces
      try {
        psql(admin, `drop database if exists ${quoteIdent(db)} with (force)`);
      } catch (e) {
        report.problems.push(`cleanup: could not drop ${db}: ${e.message}`);
        report.ok = false;
      }
    }
    rmSync(scratch, { recursive: true, force: true });
    report.cleanedUp = { databases: created.length, scratchRemoved: !existsSync(scratch) };
  }
  return report;
}

// ── CLI ────────────────────────────────────────────────────────────────────

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = Object.fromEntries(
    process.argv
      .slice(2)
      .map((a) => a.replace(/^--/, '').split(/=(.*)/s))
      .map(([k, v]) => [k, v ?? true]),
  );
  if (!args['admin-url']) {
    console.error('--admin-url is required (see header comment)');
    process.exit(2);
  }
  const report = runProof({
    adminUrl: args['admin-url'],
    sourceDb: args['source-db'],
    uploadsDir: args['uploads-dir'],
    selfSeed: args['self-seed'] === true,
    scratchRoot: args['scratch-root'],
  });
  const text = JSON.stringify(report, null, 2);
  if (args['report-file']) writeFileSync(args['report-file'], text);
  console.log(text);
  process.exit(report.ok ? 0 : 1);
}
