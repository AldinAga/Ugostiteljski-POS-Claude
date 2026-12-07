import { promises as fs } from 'node:fs';
import * as path from 'node:path';

/**
 * Injectable seam for the one non-filesystem side effect of an install:
 * restarting the node-windows service (ADR-0021 step 7/9). The real
 * implementation wraps the same `node-windows` `Service` API already used by
 * formerly `scripts/install-service.js` (removed; `.stop()` / `.start()` events); tests use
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
 * Real controller: same node-windows `Service` object shape used by
 * formerly scripts/install-service.js (removed; name/description/script), driven via its
 * stop -> start event pair (node-windows has no atomic "restart" event, so
 * we chain the two, matching the pattern the existing install script's
 * `svc.on('install', ...) -> svc.start()` already establishes).
 */
export class NodeWindowsServiceController implements ServiceController {
  constructor(
    private readonly serviceName: string,
    private readonly scriptPath: string
  ) {}

  async restart(): Promise<void> {
    // Lazy require: node-windows is a devDependency here (as it was for
    // the removed scripts/install-service.js) and is only ever exercised on a real Windows
    // service host, never in unit tests. See ./node-windows.d.ts for why
    // this is an ambient `declare module` rather than a typed import.
    const { Service } = await import('node-windows');
    const svc = new Service({
      name: this.serviceName,
      script: this.scriptPath,
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: unknown) => reject(err instanceof Error ? err : new Error(String(err)));
      svc.once('error', onError);
      svc.once('stop', () => {
        svc.removeListener('error', onError);
        svc.once('error', onError);
        svc.once('start', () => {
          svc.removeListener('error', onError);
          resolve();
        });
        svc.start();
      });
      svc.stop();
    });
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
    await fs.access(p);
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
  const oldTarget = old?.isSymbolicLink() ? await fs.readlink(link) : null;
  try {
    if (old) await fs.rm(link, { recursive: true, force: true });
    await fs.rename(staged, link);
  } catch (err) {
    await fs.rm(staged, { recursive: true, force: true }).catch(() => {});
    // Best effort: put the previous link back; the original error is the one that matters.
    if (oldTarget !== null && !(await fs.lstat(link).catch(() => null))) {
      await fs.symlink(oldTarget, link, symlinkType).catch(() => {});
    }
    throw err;
  }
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

/**
 * ADR-0021 step 7: extract (copy, in this environment — the "download+
 * unzip" step is out of this module's scope; callers hand us an already
 * extracted bundle directory) to `installs/{version}/` and swap `current`.
 */
export async function installVersion(
  layout: InstallLayout,
  version: string,
  bundleDir: string
): Promise<void> {
  const dest = versionDir(layout, version);
  await fs.rm(dest, { recursive: true, force: true });
  await copyDir(bundleDir, dest);
  await pointCurrentAt(layout, version);
}

/**
 * ADR-0021 step 9 (FAIL branch): swap `current` back to the previous,
 * known-good version. Throws if that version's directory is missing —
 * a rollback with nothing to roll back to is a bug in the caller, not a
 * silently-ignored condition.
 */
export async function rollbackTo(layout: InstallLayout, previousVersion: string): Promise<void> {
  const dir = versionDir(layout, previousVersion);
  if (!(await pathExists(dir))) {
    throw new Error(
      `Cannot roll back: installs/${previousVersion} does not exist under ${layout.installsRoot}`
    );
  }
  await pointCurrentAt(layout, previousVersion);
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
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);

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
