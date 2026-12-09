import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { guardedStart, resolveInstallsRoot } from './guarded-start.js';
import { readPendingUpdate, writePendingUpdate, type PendingUpdate } from './pending-update.js';
import { getCurrentVersion, installVersion, type InstallLayout } from './update-installer.js';

async function completeBundle(dir: string, version: string): Promise<void> {
  for (const d of ['dist', 'node_modules', 'web/pos', 'web/kds']) {
    await fs.mkdir(path.join(dir, d), { recursive: true });
  }
  await fs.writeFile(path.join(dir, 'dist', 'main.js'), '');
  await fs.writeFile(path.join(dir, 'dist', 'boot.js'), '');
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ version }));
}

const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) as any;
const marker = (over: Partial<PendingUpdate> = {}): PendingUpdate => ({
  from: '1.0.0',
  to: '2.0.0',
  bootCount: 0,
  deadline: Date.now() + 60_000,
  ...over,
});

describe('guardedStart: rollback that does not depend on the application importing', () => {
  let root: string;
  let layout: InstallLayout;
  const restart = vi.fn();
  const brokenImport = () => Promise.reject(new Error("Cannot find package 'fastify'"));

  beforeEach(async () => {
    restart.mockReset();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'guarded-start-test-'));
    layout = { installsRoot: root };
    for (const v of ['1.0.0', '2.0.0']) {
      await completeBundle(path.join(root, `staging-${v}`), v);
      await installVersion(layout, v, path.join(root, `staging-${v}`));
    }
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('import failure with a marker: rolls back, restarts, does not throw', async () => {
    await writePendingUpdate(layout, marker({ bootCount: 0 }));
    await guardedStart({ installsRoot: root, logger: logger(), restart, loadMain: brokenImport });
    expect(await getCurrentVersion(layout)).toBe('1.0.0');
    expect(await readPendingUpdate(layout)).toBeNull();
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('import failure without a marker: rethrows, nothing is touched', async () => {
    await expect(
      guardedStart({ installsRoot: root, logger: logger(), restart, loadMain: brokenImport })
    ).rejects.toThrow("Cannot find package 'fastify'");
    expect(await getCurrentVersion(layout)).toBe('2.0.0');
    expect(restart).not.toHaveBeenCalled();
  });

  it('healthy import: runs main with the counted marker', async () => {
    await writePendingUpdate(layout, marker({ bootCount: 0 }));
    const start = vi.fn().mockResolvedValue(undefined);
    await guardedStart({
      installsRoot: root,
      logger: logger(),
      restart,
      loadMain: async () => start,
    });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ bootCount: 1 }), root);
    expect(restart).not.toHaveBeenCalled();
    expect(await getCurrentVersion(layout)).toBe('2.0.0');
  });

  it('boots exhausted: rolls back without importing main at all', async () => {
    await writePendingUpdate(layout, marker({ bootCount: 3 }));
    const loadMain = vi.fn();
    await guardedStart({ installsRoot: root, logger: logger(), restart, loadMain });
    expect(loadMain).not.toHaveBeenCalled();
    expect(await getCurrentVersion(layout)).toBe('1.0.0');
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('no known install root: main starts with undefined, so it counts the boot itself', async () => {
    const start = vi.fn().mockResolvedValue(undefined);
    await guardedStart({
      installsRoot: null,
      logger: logger(),
      restart,
      loadMain: async () => start,
    });
    expect(start).toHaveBeenCalledWith(undefined, null);
  });

  it('rollback itself failing rethrows the import error and keeps the marker, until the boots run out', async () => {
    await fs.rm(path.join(root, 'installs', '1.0.0'), { recursive: true });
    await writePendingUpdate(layout, marker({ from: '1.0.0' }));
    const log = logger();
    await expect(
      guardedStart({ installsRoot: root, logger: log, restart, loadMain: brokenImport })
    ).rejects.toThrow('fastify');
    expect(restart).not.toHaveBeenCalled();
    expect((await readPendingUpdate(layout))?.bootCount).toBe(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ reason: expect.stringContaining('fastify') }),
      expect.stringContaining('marker ostaje')
    );
    // Every further boot is counted too; the one past the limit gives up for good.
    for (const n of [2, 3]) {
      await expect(
        guardedStart({ installsRoot: root, logger: logger(), restart, loadMain: brokenImport })
      ).rejects.toThrow('fastify');
      expect((await readPendingUpdate(layout))?.bootCount).toBe(n);
    }
    await guardedStart({
      installsRoot: root,
      logger: logger(),
      restart,
      loadMain: brokenImport,
    }).catch(() => {});
    expect(await readPendingUpdate(layout)).toBeNull();
    expect(restart).not.toHaveBeenCalled();
  });

  it('passes the resolved installs root on to main', async () => {
    const start = vi.fn().mockResolvedValue(undefined);
    await guardedStart({
      installsRoot: root,
      logger: logger(),
      restart,
      loadMain: async () => start,
    });
    expect(start).toHaveBeenCalledWith(null, root);
  });

  it('a missing current is pointed back before anything starts, and leftovers are removed', async () => {
    await writePendingUpdate(layout, marker({ bootCount: 0 }));
    await fs.rm(path.join(root, 'current'), { recursive: true, force: true });
    await fs.mkdir(path.join(root, 'installs', '3.0.0.tmp'));
    await fs.mkdir(path.join(root, 'current.new'));
    const start = vi.fn().mockResolvedValue(undefined);
    await guardedStart({
      installsRoot: root,
      logger: logger(),
      restart,
      loadMain: async () => start,
    });
    expect(await getCurrentVersion(layout)).toBe('1.0.0');
    expect(await fs.readdir(path.join(root, 'installs'))).not.toContain('3.0.0.tmp');
    await expect(fs.lstat(path.join(root, 'current.new'))).rejects.toThrow();
  });

  it('resolveInstallsRoot reads the env var, then the .env next to the working directory', async () => {
    expect(await resolveInstallsRoot({ UPDATE_INSTALLS_ROOT: 'X:\\root' }, root)).toBe('X:\\root');
    await fs.writeFile(path.join(root, '.env'), 'PORT=1\nUPDATE_INSTALLS_ROOT="D:\\Gate"\n');
    expect(await resolveInstallsRoot({}, root)).toBe('D:\\Gate');
    expect(await resolveInstallsRoot({}, path.join(root, 'nope'))).toBeNull();
  });
});
