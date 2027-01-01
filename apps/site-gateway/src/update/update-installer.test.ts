import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  backupCurrentInstall,
  getCurrentVersion,
  installVersion,
  pruneOldBackups,
  REQUIRED_BUNDLE_PATHS,
  repairInstallLayout,
  rollbackTo,
  NoopServiceController,
  ExitServiceController,
  type InstallLayout,
} from './update-installer.js';
import { RESTART_EXIT_CODE } from '../core/shutdown.js';

async function writeVersionedBundle(dir: string, version: string): Promise<void> {
  await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
  await fs.mkdir(path.join(dir, 'node_modules'), { recursive: true });
  await fs.mkdir(path.join(dir, 'web', 'pos'), { recursive: true });
  await fs.mkdir(path.join(dir, 'web', 'kds'), { recursive: true });
  await fs.writeFile(path.join(dir, 'dist', 'main.js'), '');
  await fs.writeFile(path.join(dir, 'dist', 'boot.js'), '');
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ version }));
  await fs.writeFile(path.join(dir, 'marker.txt'), `this is version ${version}`);
}

describe('update-installer', () => {
  let root: string;
  let layout: InstallLayout;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'site-gateway-update-test-'));
    layout = { installsRoot: root };
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('installs a first version and points current at it', async () => {
    const bundle = path.join(root, 'staging-1.0.0');
    await writeVersionedBundle(bundle, '1.0.0');

    await installVersion(layout, '1.0.0', bundle);

    expect(await getCurrentVersion(layout)).toBe('1.0.0');
    const marker = await fs.readFile(path.join(root, 'current', 'marker.txt'), 'utf-8');
    expect(marker).toBe('this is version 1.0.0');
  });

  it('proves a failed health check actually restores the previous version files', async () => {
    // Install v1
    const bundleV1 = path.join(root, 'staging-1.0.0');
    await writeVersionedBundle(bundleV1, '1.0.0');
    await installVersion(layout, '1.0.0', bundleV1);
    expect(await getCurrentVersion(layout)).toBe('1.0.0');

    // Step 5: back up current (v1) before touching anything
    const previousVersion = await backupCurrentInstall(layout);
    expect(previousVersion).toBe('1.0.0');

    // Step 7: install v2 (simulating a bad release)
    const bundleV2 = path.join(root, 'staging-2.0.0');
    await writeVersionedBundle(bundleV2, '2.0.0');
    await installVersion(layout, '2.0.0', bundleV2);
    expect(await getCurrentVersion(layout)).toBe('2.0.0');

    // Simulate step 8 failing, then step 9's automatic rollback.
    const healthCheckPassed = false;
    if (!healthCheckPassed) {
      await rollbackTo(layout, previousVersion as string);
    }

    // Prove the rollback actually restored v1's files, not just its label.
    expect(await getCurrentVersion(layout)).toBe('1.0.0');
    const marker = await fs.readFile(path.join(root, 'current', 'marker.txt'), 'utf-8');
    expect(marker).toBe('this is version 1.0.0');

    // v2's files are still on disk (not deleted) so a future forward-fix
    // doesn't need a fresh download — only `current` moved.
    const v2Marker = await fs.readFile(path.join(root, 'installs', '2.0.0', 'marker.txt'), 'utf-8');
    expect(v2Marker).toBe('this is version 2.0.0');
  });

  it('rejects rolling back to a version with no backup directory', async () => {
    const bundle = path.join(root, 'staging-1.0.0');
    await writeVersionedBundle(bundle, '1.0.0');
    await installVersion(layout, '1.0.0', bundle);

    await expect(rollbackTo(layout, '0.9.0')).rejects.toThrow();
  });

  it('prunes old backups but keeps the N most recent plus whatever is current', async () => {
    for (const version of ['1.0.0', '1.1.0', '1.2.0', '1.3.0']) {
      const bundle = path.join(root, `staging-${version}`);
      await writeVersionedBundle(bundle, version);
      await installVersion(layout, version, bundle);
      // Ensure distinct mtimes across iterations on fast filesystems.
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const removed = await pruneOldBackups(layout, 2);

    expect(removed).toContain('1.0.0');
    const remaining = await fs.readdir(path.join(root, 'installs'));
    expect(remaining.sort()).toEqual(['1.2.0', '1.3.0'].sort());
    // current (1.3.0) is always preserved regardless of `keep` count
    expect(await getCurrentVersion(layout)).toBe('1.3.0');
  });

  it('NoopServiceController counts restarts without touching a real service', async () => {
    const controller = new NoopServiceController();
    await controller.restart();
    await controller.restart();
    expect(controller.restartCount).toBe(2);
  });

  it('refuses a bundle with missing parts and leaves no folder under the version name', async () => {
    const bundle = path.join(root, 'staging-2.0.0');
    await writeVersionedBundle(bundle, '2.0.0');
    await fs.rm(path.join(bundle, 'web', 'kds'), { recursive: true });
    await fs.rm(path.join(bundle, 'node_modules'), { recursive: true });

    await expect(installVersion(layout, '2.0.0', bundle)).rejects.toThrow(/node_modules.*web.kds/s);

    expect(await getCurrentVersion(layout)).toBeNull();
    const installs = await fs.readdir(path.join(root, 'installs')).catch(() => []);
    expect(installs).toEqual([]);
  });

  it.each(REQUIRED_BUNDLE_PATHS)('refuses a bundle missing only %s', async (rel) => {
    const bundle = path.join(root, 'staging-2.0.0');
    await writeVersionedBundle(bundle, '2.0.0');
    await fs.rm(path.join(bundle, ...rel.split('/')), { recursive: true });

    await expect(installVersion(layout, '2.0.0', bundle)).rejects.toThrow(
      `incomplete, missing: ${rel}`
    );
  });

  it('refuses to overwrite the running version and unsafe names', async () => {
    const bundle = path.join(root, 'staging-1.0.0');
    await writeVersionedBundle(bundle, '1.0.0');
    await installVersion(layout, '1.0.0', bundle);
    await expect(installVersion(layout, '1.0.0', bundle)).rejects.toThrow(/currently running/);
    expect(await fs.readFile(path.join(root, 'current', 'marker.txt'), 'utf-8')).toBe(
      'this is version 1.0.0'
    );
    await expect(installVersion(layout, '..', bundle)).rejects.toThrow(/unsafe/);
    await expect(installVersion(layout, 'a/../../b', bundle)).rejects.toThrow(/unsafe/);
  });

  it('rollbackTo refuses an incomplete version, and falls back only when asked to', async () => {
    for (const v of ['1.0.0', '1.1.0', '1.2.0']) {
      const bundle = path.join(root, `staging-${v}`);
      await writeVersionedBundle(bundle, v);
      await installVersion(layout, v, bundle);
      await new Promise((r) => setTimeout(r, 5));
    }
    await fs.rm(path.join(root, 'installs', '1.1.0', 'node_modules'), { recursive: true });
    await expect(rollbackTo(layout, '1.1.0')).rejects.toThrow(/incomplete, missing: node_modules/);
    expect(await getCurrentVersion(layout)).toBe('1.2.0');
    expect(await rollbackTo(layout, '1.1.0', { fallbackExcluding: ['1.2.0'] })).toBe('1.0.0');
    expect(await getCurrentVersion(layout)).toBe('1.0.0');
  });

  it('pruning ignores *.tmp, and repair removes the leftovers of an interrupted install', async () => {
    for (const v of ['1.0.0', '1.1.0']) {
      const bundle = path.join(root, `staging-${v}`);
      await writeVersionedBundle(bundle, v);
      await installVersion(layout, v, bundle);
    }
    await fs.mkdir(path.join(root, 'installs', '1.2.0.tmp'));
    expect(await pruneOldBackups(layout, 1)).not.toContain('1.2.0.tmp');
    expect(await fs.readdir(path.join(root, 'installs'))).toContain('1.2.0.tmp');

    await fs.mkdir(path.join(root, 'current.new'));
    await repairInstallLayout(layout);
    expect(await fs.readdir(path.join(root, 'installs'))).not.toContain('1.2.0.tmp');
    await expect(fs.lstat(path.join(root, 'current.new'))).rejects.toThrow();
    expect(await getCurrentVersion(layout)).toBe('1.1.0');
  });

  it('repair with a dangling current picks the preferred complete version, else the newest', async () => {
    for (const v of ['1.0.0', '1.1.0', '1.2.0']) {
      const bundle = path.join(root, `staging-${v}`);
      await writeVersionedBundle(bundle, v);
      await installVersion(layout, v, bundle);
      await new Promise((r) => setTimeout(r, 5));
    }
    await fs.rm(path.join(root, 'installs', '1.2.0'), { recursive: true });
    expect(await repairInstallLayout(layout, '1.0.0')).toBe('1.0.0');
    await fs.rm(path.join(root, 'installs', '1.0.0'), { recursive: true });
    expect(await repairInstallLayout(layout, '1.0.0')).toBe('1.1.0');
    // 30 s: three bundles are written, installed and removed on disk; a slow disk passed 5 s only by luck.
  }, 30_000);

  it('ExitServiceController restarts by shutting down with the restart exit code', async () => {
    const shutdown = vi.fn();
    await new ExitServiceController(shutdown).restart();
    expect(shutdown).toHaveBeenCalledWith('update', RESTART_EXIT_CODE);
  });
});
