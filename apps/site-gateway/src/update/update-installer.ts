import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { RESTART_EXIT_CODE } from '../core/shutdown.js';

/**
 * Injectable seam for the one non-filesystem side effect of an install:
 * restarting the service (ADR-0021 step 7/9); tests use
 * `NoopServiceController` so the filesystem logic can be proven without a
 * real Windows service host (ADR-0021's "Negative consequences" note: CI
 * can unit-test manifest/signature/rollback logic without a Windows runner).
 */
export interface ServiceController {
  restart(): Promise<void>;
}

/** No-op controller for tests / non-Windows dev environments. */
export class NoopServiceController implements ServiceController {
  public restartCount = 0;

  async restart(): Promise<void> {
    this.restartCount += 1;
  }
}

/**
 * Restarts by exiting with RESTART_EXIT_CODE: the service recovery actions (failureflag 1) bring
 * the host back on `current`. Stopping the service from inside it could never reach a "start" step.
 */
export class ExitServiceController implements ServiceController {
  constructor(private readonly shutdown: (signal: string, code?: number) => unknown) {}

  async restart(): Promise<void> {
    void this.shutdown('update', RESTART_EXIT_CODE);
  }
}

export interface InstallLayout {
  /** Root directory holding `installs/{version}/` and the `current` junction/symlink. */
  installsRoot: string;
}

function versionDir(layout: InstallLayout, version: string): string {
  return path.join(layout.installsRoot, 'installs', version);
}

function currentLinkPath(layout: InstallLayout): string {
  return path.join(layout.installsRoot, 'current');
}

async function pathExists(p: string): Promise<boolean> {
  try {
    // stat, not access: on Windows access succeeds on a junction whose target is gone.
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function copyDir(src: string, dest: string): Promise<void> {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDir(srcPath, destPath);
    } else {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

/**
 * Point `current` at `installs/{version}`. Uses a junction on win32 (matches
 * ADR-0021's "swap a symlink/junction, same mechanism Windows service
 * installers already use") and a symlink elsewhere, so this is portable
 * enough to unit-test on any OS.
 */
export async function pointCurrentAt(layout: InstallLayout, version: string): Promise<void> {
  const link = currentLinkPath(layout);
  const target = versionDir(layout, version);
  const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';
  // The new link is built under a temp name first, so a failure to create it leaves the old
  // `current` untouched.
  const staged = `${link}.new`;
  await fs.rm(staged, { recursive: true, force: true });
  await fs.symlink(target, staged, symlinkType);

  // lstat, not access: access follows the link, so a dangling `current` (its version folder was
  // deleted) looked absent, was never removed, and the rename below then failed with EEXIST.
  const old = await fs.lstat(link).catch(() => null);
  // The old link is renamed aside instead of deleted: a power cut between the two renames leaves
  // `current.old` (repairInstallLayout restores from installs/), not a `current` that is gone with
  // nothing to say what it was. shortcut: the two renames are still not one atomic step; Windows has
  // no atomic replace for a junction.
  const aside = `${link}.old`;
  try {
    await fs.rm(aside, { recursive: true, force: true });
    if (old) await fs.rename(link, aside);
    await fs.rename(staged, link);
  } catch (err) {
    await fs.rm(staged, { recursive: true, force: true }).catch(() => {});
    if (old && !(await fs.lstat(link).catch(() => null))) {
      await fs.rename(aside, link).catch(() => {});
    }
    throw err;
  }
  await fs.rm(aside, { recursive: true, force: true }).catch(() => {});
}

const SAFE_VERSION = /^[0-9A-Za-z][0-9A-Za-z._-]*$/;

/** A version becomes a folder name under installs/, so nothing that could climb out of it. */
export function isSafeVersion(v: unknown): v is string {
  return typeof v === 'string' && SAFE_VERSION.test(v) && !v.includes('..');
}

/**
 * Which version `current` points at, if any (by reading back the versioned
 * directory name from the resolved link target).
 */
export async function getCurrentVersion(layout: InstallLayout): Promise<string | null> {
  const link = currentLinkPath(layout);
  if (!(await pathExists(link))) return null;
  const real = await fs.realpath(link);
  return path.basename(real);
}

/**
 * ADR-0021 step 5: save the CURRENT install directory as a versioned backup
 * before touching anything. Idempotent — if `installs/{currentVersion}`
 * already holds the current bundle (the common case, since `current` is a
 * link into `installs/`), this is a no-op; it only copies when `current` is
 * a plain directory rather than a link (first-ever install layouts).
 */
export async function backupCurrentInstall(layout: InstallLayout): Promise<string | null> {
  const link = currentLinkPath(layout);
  if (!(await pathExists(link))) return null;

  const stat = await fs.lstat(link);
  if (stat.isSymbolicLink()) {
    // Already versioned under installs/; nothing to copy.
    return getCurrentVersion(layout);
  }

  // Plain directory: this is pre-ADR-0021 layout. Adopt it under a
  // synthetic version name derived from its own package.json if possible,
  // else "unversioned".
  let version = 'unversioned';
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(link, 'package.json'), 'utf-8'));
    if (typeof pkg.version === 'string') version = pkg.version;
  } catch {
    // fall through with "unversioned"
  }
  const dest = versionDir(layout, version);
  await copyDir(link, dest);
  return version;
}

/** What a bundle must hold to run as `current`; a zip missing any of these boots into a crash loop. */
export const REQUIRED_BUNDLE_PATHS = [
  'dist/boot.js',
  'dist/main.js',
  'node_modules',
  'package.json',
  'web/pos',
  'web/kds',
];

async function missingBundlePaths(dir: string): Promise<string[]> {
  const missing: string[] = [];
  for (const rel of REQUIRED_BUNDLE_PATHS) {
    if (!(await pathExists(path.join(dir, rel)))) missing.push(rel);
  }
  return missing;
}

/** Complete installed versions, newest first (by folder mtime, like pruning), minus `exclude`. */
async function listValidVersions(layout: InstallLayout, exclude: string[] = []): Promise<string[]> {
  const installsDir = path.join(layout.installsRoot, 'installs');
  const entries = await fs.readdir(installsDir, { withFileTypes: true }).catch(() => []);
  const found: { name: string; mtime: number }[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || !isSafeVersion(e.name) || e.name.endsWith('.tmp')) continue;
    if (exclude.includes(e.name)) continue;
    const dir = path.join(installsDir, e.name);
    if ((await missingBundlePaths(dir)).length > 0) continue;
    found.push({ name: e.name, mtime: (await fs.stat(dir)).mtimeMs });
  }
  return found.sort((a, b) => b.mtime - a.mtime).map((f) => f.name);
}

/**
 * Run at start-up, before anything else: puts `current` on `preferred` (or else the newest complete
 * version) when it is missing or dangling, and removes what an interrupted install left behind
 * (installs/*.tmp, current.new, current.old). Returns the version it repointed to, if any.
 */
export async function repairInstallLayout(
  layout: InstallLayout,
  preferred?: string
): Promise<string | null> {
  const link = currentLinkPath(layout);
  let repointed: string | null = null;
  if (!(await pathExists(link))) {
    const valid = await listValidVersions(layout);
    const target = preferred && valid.includes(preferred) ? preferred : valid[0];
    if (target) {
      await pointCurrentAt(layout, target);
      repointed = target;
    }
  }
  if (await pathExists(link)) {
    await fs.rm(`${link}.old`, { recursive: true, force: true });
  }
  await fs.rm(`${link}.new`, { recursive: true, force: true });
  const installsDir = path.join(layout.installsRoot, 'installs');
  for (const e of await fs.readdir(installsDir).catch(() => [] as string[])) {
    if (e.endsWith('.tmp'))
      await fs.rm(path.join(installsDir, e), { recursive: true, force: true });
  }
  return repointed;
}

/**
 * ADR-0021 step 7: extract (copy, in this environment — the "download+
 * unzip" step is out of this module's scope; callers hand us an already
 * extracted bundle directory) to `installs/{version}/` and swap `current`.
 * The copy is built under a temporary name and renamed, so a half-copied folder never carries a
 * real version name (rollback and pruning trust those names).
 */
export async function installVersion(
  layout: InstallLayout,
  version: string,
  bundleDir: string
): Promise<void> {
  if (!isSafeVersion(version)) throw new Error(`Refusing unsafe version name: ${version}`);
  const missing = await missingBundlePaths(bundleDir);
  if (missing.length > 0) {
    throw new Error(`Bundle ${version} is incomplete, missing: ${missing.join(', ')}`);
  }
  // The folder below would be deleted and replaced: never the version that is running (it is also
  // `from` of a pending update, which a rollback has to return to).
  if ((await getCurrentVersion(layout).catch(() => null)) === version) {
    throw new Error(`Version ${version} is the one currently running; refusing to overwrite it`);
  }

  const dest = versionDir(layout, version);
  const tmp = `${dest}.tmp`;
  try {
    await fs.rm(tmp, { recursive: true, force: true });
    await copyDir(bundleDir, tmp);
    await fs.rm(dest, { recursive: true, force: true });
    await fs.rename(tmp, dest);
  } catch (err) {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  await pointCurrentAt(layout, version);
}

/**
 * ADR-0021 step 9 (FAIL branch): swap `current` back to the previous,
 * known-good version. Throws if that version's directory is missing —
 * a rollback with nothing to roll back to is a bug in the caller, not a
 * silently-ignored condition.
 */
export async function rollbackTo(
  layout: InstallLayout,
  previousVersion: string,
  opts: { fallbackExcluding?: string[] } = {}
): Promise<string> {
  let target = previousVersion;
  if (!isSafeVersion(previousVersion)) {
    throw new Error(`Cannot roll back: unsafe version name ${previousVersion}`);
  }
  const dir = versionDir(layout, previousVersion);
  const exists = await pathExists(dir);
  const missing = exists ? await missingBundlePaths(dir) : [];
  if (!exists || missing.length > 0) {
    const why = exists
      ? `installs/${previousVersion} is incomplete, missing: ${missing.join(', ')}`
      : `installs/${previousVersion} does not exist under ${layout.installsRoot}`;
    // Opt-in: the next newest complete version, so a damaged `from` still leaves a way back.
    const next = opts.fallbackExcluding
      ? (await listValidVersions(layout, [...opts.fallbackExcluding, previousVersion]))[0]
      : undefined;
    if (!next) throw new Error(`Cannot roll back: ${why}`);
    target = next;
  }
  await pointCurrentAt(layout, target);
  return target;
}

/**
 * ADR-0021 step 9 (SUCCESS branch): prune backups older than the N most
 * recent versions (by directory mtime), always keeping whichever version
 * `current` points at.
 */
export async function pruneOldBackups(layout: InstallLayout, keep: number): Promise<string[]> {
  const installsDir = path.join(layout.installsRoot, 'installs');
  if (!(await pathExists(installsDir))) return [];

  const currentVersion = await getCurrentVersion(layout);
  const entries = await fs.readdir(installsDir, { withFileTypes: true });
  // *.tmp is a copy in progress, not a version.
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.endsWith('.tmp'))
    .map((e) => e.name);

  const withMtime = await Promise.all(
    dirs.map(async (name) => ({
      name,
      mtime: (await fs.stat(path.join(installsDir, name))).mtimeMs,
    }))
  );
  withMtime.sort((a, b) => b.mtime - a.mtime);

  const toRemove = withMtime
    .filter((d) => d.name !== currentVersion)
    .slice(Math.max(0, keep - 1))
    .map((d) => d.name);

  for (const name of toRemove) {
    await fs.rm(path.join(installsDir, name), { recursive: true, force: true });
  }
  return toRemove;
}
