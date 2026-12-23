// Run: node --test scripts/backup-restore-proof.test.mjs
// Integration cases need a Postgres server: set PROOF_ADMIN_URL (a role that may
// create/drop databases). Without it, or without pg_dump/pg_restore/psql, they
// are skipped and say so; they never pass silently.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compareSnapshots, hashDir, runProof, toolsAvailable } from './backup-restore-proof.mjs';

function tree(files) {
  const d = mkdtempSync(join(tmpdir(), 'brp-unit-'));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(d, p, '..'), { recursive: true });
    writeFileSync(join(d, p), c);
  }
  return d;
}

test('hashDir is stable and sees content, rename and extra file', () => {
  const a = tree({ 'x/a.bin': 'one', 'b.bin': 'two' });
  const same = tree({ 'b.bin': 'two', 'x/a.bin': 'one' });
  assert.equal(hashDir(a).sha256, hashDir(same).sha256);
  assert.equal(hashDir(a).files, 2);
  for (const changed of [
    { 'x/a.bin': 'ONE', 'b.bin': 'two' },
    { 'x/c.bin': 'one', 'b.bin': 'two' },
    { 'x/a.bin': 'one', 'b.bin': 'two', 'extra.bin': '' },
  ]) {
    assert.notEqual(hashDir(tree(changed)).sha256, hashDir(a).sha256);
  }
});

test('compareSnapshots flags row count, content, missing and extra tables', () => {
  const before = { 'public.a': { rows: 3, md5: 'x' }, 'public.b': { rows: 0, md5: 'empty' } };
  assert.deepEqual(compareSnapshots(before, structuredClone(before)), []);
  assert.equal(compareSnapshots(before, { ...before, 'public.a': { rows: 2, md5: 'x' } }).length, 1);
  assert.equal(compareSnapshots(before, { ...before, 'public.a': { rows: 3, md5: 'y' } }).length, 1);
  assert.equal(compareSnapshots(before, { 'public.a': before['public.a'] }).length, 1);
  assert.equal(compareSnapshots(before, { ...before, 'public.c': { rows: 0, md5: 'empty' } }).length, 1);
});

const adminUrl = process.env.PROOF_ADMIN_URL;
const skip = !adminUrl || !toolsAvailable() ? 'needs PROOF_ADMIN_URL and pg_dump/pg_restore/psql' : false;

test('self-seeded dump and restore match, and nothing is left behind', { skip }, () => {
  const root = mkdtempSync(join(tmpdir(), 'brp-root-'));
  const r = runProof({ adminUrl, selfSeed: true, scratchRoot: root, log: () => {} });
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.ok(Object.keys(r.tables).length >= 4);
  assert.equal(r.tables['public.orders'].after.rows, 500);
  assert.equal(r.uploads.after.files, 4);
  assert.equal(r.cleanedUp.scratchRemoved, true);
  assert.deepEqual(readdirSync(root), []);
  rmSync(root, { recursive: true, force: true });
});

test('a row lost or altered in the restored database fails the proof', { skip }, () => {
  const psql = process.env.PG_BIN ? join(process.env.PG_BIN, 'psql') : 'psql';
  for (const sql of ['delete from orders where id = 1', "update orders set note = 'x' where id = 1"]) {
    const r = runProof({
      adminUrl,
      selfSeed: true,
      log: () => {},
      afterRestore: (env) => execFileSync(psql, ['-X', '-c', sql], { env: { ...process.env, ...env }, stdio: 'ignore' }),
    });
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => p.startsWith('public.orders')), r.problems.join('; '));
  }
});
