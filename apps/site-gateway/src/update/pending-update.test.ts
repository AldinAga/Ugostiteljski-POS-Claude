import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  beginPendingBoot,
  finishPendingBoot,
  readPendingUpdate,
  writePendingUpdate,
  type PendingUpdate,
} from './pending-update.js';
import { getCurrentVersion, installVersion, type InstallLayout } from './update-installer.js';

async function completeBundle(dir: string, version: string): Promise<void> {
  await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
  await fs.mkdir(path.join(dir, 'node_modules'), { recursive: true });
  await fs.mkdir(path.join(dir, 'web', 'pos'), { recursive: true });
  await fs.mkdir(path.join(dir, 'web', 'kds'), { recursive: true });
  await fs.writeFile(path.join(dir, 'dist', 'main.js'), '');
  await fs.writeFile(path.join(dir, 'dist', 'boot.js'), '');
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ version }));
}

const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) as any;

describe('pending update, across the restart', () => {
  let root: string;
  let layout: InstallLayout;
  const restart = vi.fn();

  const pending = (over: Partial<PendingUpdate> = {}): PendingUpdate => ({
    from: '1.0.0',
    to: '2.0.0',
    bootCount: 0,
    deadline: Date.now() + 60_000,
    ...over,
  });

  beforeEach(async () => {
    restart.mockReset();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'pending-update-test-'));
    layout = { installsRoot: root };
    for (const v of ['1.0.0', '2.0.0']) {
      await completeBundle(path.join(root, `staging-${v}`), v);
      await installVersion(layout, v, path.join(root, `staging-${v}`));
    }
    // installVersion leaves current at 2.0.0, the freshly installed version.
    await fs.writeFile(path.join(root, '.env'), 'PORT=3100\nUPDATE_CURRENT_VERSION=1.0.0\n');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('does nothing at boot when no update is pending', async () => {
    expect(await beginPendingBoot(layout, { logger: logger(), restart })).toBeNull();
    expect(restart).not.toHaveBeenCalled();
  });

  it('counts the boot in the marker before anything can crash', async () => {
    await writePendingUpdate(layout, pending());
    const marker = await beginPendingBoot(layout, { logger: logger(), restart });
    expect(marker?.bootCount).toBe(1);
    expect((await readPendingUpdate(layout))?.bootCount).toBe(1);
    expect(restart).not.toHaveBeenCalled();
  });

  it('rolls back and restarts once the new version has failed to come up 3 times', async () => {
    await writePendingUpdate(layout, pending({ bootCount: 3 }));
    const log = logger();
    expect(await beginPendingBoot(layout, { logger: log, restart })).toBeNull();
    expect(await getCurrentVersion(layout)).toBe('1.0.0');
    expect(await readPendingUpdate(layout)).toBeNull();
    expect(restart).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ reason: expect.stringContaining('3') }),
      expect.any(String)
    );
  });

  it('on a ready gateway: clears the marker, records the version in .env, prunes', async () => {
    await writePendingUpdate(layout, pending({ bootCount: 1 }));
    await finishPendingBoot(layout, pending({ bootCount: 1 }), {
      logger: logger(),
      checkReady: async () => true,
      restart,
      keepBackups: 1,
    });
    expect(await readPendingUpdate(layout)).toBeNull();
    expect(await fs.readFile(path.join(root, '.env'), 'utf8')).toBe(
      'PORT=3100\nUPDATE_CURRENT_VERSION=2.0.0\n'
    );
    expect(await getCurrentVersion(layout)).toBe('2.0.0');
    expect(restart).not.toHaveBeenCalled();
  });

  it('on a gateway that never gets ready: rolls current back, logs why, restarts', async () => {
    await writePendingUpdate(layout, pending({ bootCount: 1, deadline: Date.now() - 1 }));
    const log = logger();
    await finishPendingBoot(layout, pending({ bootCount: 1, deadline: Date.now() - 1 }), {
      logger: log,
      checkReady: async () => false,
      restart,
    });
    expect(await getCurrentVersion(layout)).toBe('1.0.0');
    expect(await readPendingUpdate(layout)).toBeNull();
    expect(await fs.readFile(path.join(root, '.env'), 'utf8')).toContain('UPDATE_CURRENT_VERSION=1.0.0');
    expect(restart).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ from: '1.0.0', to: '2.0.0', reason: expect.any(String) }),
      expect.any(String)
    );
  });

  it('never loops: when the previous version is gone it logs, drops the marker and stays up', async () => {
    await fs.rm(path.join(root, 'installs', '1.0.0'), { recursive: true });
    await writePendingUpdate(layout, pending({ deadline: Date.now() - 1 }));
    const log = logger();
    await finishPendingBoot(layout, pending({ deadline: Date.now() - 1 }), {
      logger: log,
      checkReady: async () => false,
      restart,
    });
    expect(restart).not.toHaveBeenCalled();
    expect(await readPendingUpdate(layout)).toBeNull();
    expect(await getCurrentVersion(layout)).toBe('2.0.0');
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ err: expect.anything() }), expect.any(String));
  });
});
