// @vitest-environment node
// Covers scripts/sync-menu-images.mjs. It lives here because pos-web is one of the three apps whose
// build runs the script and the repo root has no test runner. Each case runs a copy of the script in a
// throwaway repo layout, so nothing under the real apps/ is touched.
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const realScript = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../scripts/sync-menu-images.mjs'
);
const dirs = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

function fakeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'sync-menu-'));
  dirs.push(root);
  mkdirSync(join(root, 'scripts'));
  copyFileSync(realScript, join(root, 'scripts', 'sync-menu-images.mjs'));
  mkdirSync(join(root, 'assets', 'menu-images'), { recursive: true });
  writeFileSync(join(root, 'assets', 'menu-images', 'baklava.webp'), 'a');
  writeFileSync(join(root, 'assets', 'menu-images', 'srpska-salata.webp'), 'b');
  return root;
}

function run(root, ...args) {
  return spawnSync(process.execPath, [join(root, 'scripts', 'sync-menu-images.mjs'), ...args], {
    encoding: 'utf8',
  });
}

const menuDir = (root, app) => join(root, 'apps', app, 'public', 'menu');

describe('sync-menu-images', () => {
  it('syncs only the app it is given and leaves the other apps alone', () => {
    const root = fakeRepo();
    // A file the other app's own run produced earlier: if this run touched guest-web it would
    // either be removed (not in the source) or sit next to new copies.
    mkdirSync(menuDir(root, 'guest-web'), { recursive: true });
    writeFileSync(join(menuDir(root, 'guest-web'), 'only-guest.webp'), 'x');

    const result = run(root, 'pos-web');

    expect(result.status).toBe(0);
    expect(readdirSync(menuDir(root, 'pos-web')).sort()).toEqual([
      'baklava.webp',
      'srpska-salata.webp',
    ]);
    expect(readdirSync(menuDir(root, 'guest-web'))).toEqual(['only-guest.webp']);
    expect(existsSync(menuDir(root, 'admin-web'))).toBe(false);
  });

  it('syncs all three apps when no app is given, for running it by hand', () => {
    const root = fakeRepo();

    const result = run(root);

    expect(result.status).toBe(0);
    for (const app of ['pos-web', 'guest-web', 'admin-web']) {
      expect(readdirSync(menuDir(root, app)).sort()).toEqual([
        'baklava.webp',
        'srpska-salata.webp',
      ]);
    }
  });

  it('removes files in its own folder that are no longer in the source', () => {
    const root = fakeRepo();
    mkdirSync(menuDir(root, 'pos-web'), { recursive: true });
    writeFileSync(join(menuDir(root, 'pos-web'), 'deleted-upstream.webp'), 'old');

    expect(run(root, 'pos-web').status).toBe(0);

    expect(readdirSync(menuDir(root, 'pos-web')).sort()).toEqual([
      'baklava.webp',
      'srpska-salata.webp',
    ]);
  });

  it('fails on an unknown app instead of falling back to all of them', () => {
    const root = fakeRepo();

    const result = run(root, 'kds-web');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('unknown app "kds-web"');
    expect(existsSync(join(root, 'apps'))).toBe(false);
  });
});
