import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  beginPendingBoot,
  checkLocalReady,
  finishPendingBoot,
  readinessHost,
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
    expect(await fs.readFile(path.join(root, '.env'), 'utf8')).toContain(
      'UPDATE_CURRENT_VERSION=1.0.0'
    );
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
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.anything() }),
      expect.any(String)
    );
  });

  it('boot 2 -> 3 is let through, boot 3 -> 4 rolls back (the limit is exactly MAX_BOOTS)', async () => {
    await writePendingUpdate(layout, pending({ bootCount: 2 }));
    expect((await beginPendingBoot(layout, { logger: logger(), restart }))?.bootCount).toBe(3);
    expect(restart).not.toHaveBeenCalled();
    expect(await getCurrentVersion(layout)).toBe('2.0.0');

    expect(await beginPendingBoot(layout, { logger: logger(), restart })).toBeNull();
    expect(await getCurrentVersion(layout)).toBe('1.0.0');
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('the deadline starts at the first boot of the new version, once', async () => {
    const stale = Date.now() - 10_000;
    await writePendingUpdate(layout, pending({ deadline: stale }));
    const first = await beginPendingBoot(layout, { logger: logger(), restart });
    expect(first!.deadline).toBeGreaterThan(Date.now() + 60_000);
    expect(first!.firstBootAt).toBeTypeOf('number');
    const second = await beginPendingBoot(layout, { logger: logger(), restart });
    expect(second!.deadline).toBe(first!.deadline);
    expect(second!.firstBootAt).toBe(first!.firstBootAt);
  });

  it('a boot that reached listen is given back, so restarts of a healthy gateway do not use up the boots', async () => {
    await writePendingUpdate(layout, pending({ bootCount: 2 }));
    const m = (await beginPendingBoot(layout, { logger: logger(), restart }))!;
    let calls = 0;
    await finishPendingBoot(layout, m, {
      logger: logger(),
      // Looked at after the boot was given back: 3 counted, 1 returned.
      checkReady: async () => {
        if (calls++ === 0) expect((await readPendingUpdate(layout))?.bootCount).toBe(2);
        return true;
      },
      restart,
    });
    expect(calls).toBe(1);
  });

  it('an oversized or traversing version in the marker is refused, as is a corrupt file', async () => {
    const file = path.join(root, 'data', 'update-pending.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(pending({ from: '..\\..\\evil' })));
    await expect(readPendingUpdate(layout)).rejects.toThrow(/malformed/);
    await fs.writeFile(file, JSON.stringify(pending({ to: '1..2' })));
    await expect(readPendingUpdate(layout)).rejects.toThrow(/malformed/);
    await fs.writeFile(file, '{ not json');
    await expect(readPendingUpdate(layout)).rejects.toThrow(/valid JSON/);
  });

  it('a corrupt marker rolls back to the newest complete version that is not current, then restarts', async () => {
    await fs.mkdir(path.join(root, 'data'), { recursive: true });
    await fs.writeFile(path.join(root, 'data', 'update-pending.json'), '{ torn');
    expect(await beginPendingBoot(layout, { logger: logger(), restart })).toBeNull();
    expect(await getCurrentVersion(layout)).toBe('1.0.0');
    expect(await readPendingUpdate(layout)).toBeNull();
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('a marker that is locked for good is left alone: no delete, no rollback', async () => {
    await writePendingUpdate(layout, pending());
    const spy = vi
      .spyOn(fs, 'readFile')
      .mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    const sleep = vi.fn().mockResolvedValue(undefined);
    expect(await beginPendingBoot(layout, { logger: logger(), restart, sleep })).toBeNull();
    expect(spy).toHaveBeenCalledTimes(5);
    spy.mockRestore();
    expect(await readPendingUpdate(layout)).not.toBeNull();
    expect(await getCurrentVersion(layout)).toBe('2.0.0');
    expect(restart).not.toHaveBeenCalled();
  });

  it('a transient EBUSY on the marker is retried and the boot counts normally', async () => {
    await writePendingUpdate(layout, pending());
    const real = fs.readFile.bind(fs);
    const spy = vi
      .spyOn(fs, 'readFile')
      .mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }))
      .mockImplementation(real as any);
    const m = await beginPendingBoot(layout, { logger: logger(), restart, sleep: async () => {} });
    spy.mockRestore();
    expect(m?.bootCount).toBe(1);
    expect(restart).not.toHaveBeenCalled();
  });

  it('a boot that cannot be written down is treated as the last one: rolls back instead of looping', async () => {
    await writePendingUpdate(layout, pending());
    const spy = vi.spyOn(fs, 'mkdir').mockRejectedValueOnce(new Error('disk full'));
    expect(await beginPendingBoot(layout, { logger: logger(), restart })).toBeNull();
    spy.mockRestore();
    expect(await getCurrentVersion(layout)).toBe('1.0.0');
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('rolls back to the next newest complete version when `from` is damaged', async () => {
    await completeBundle(path.join(root, 'staging-0.9.0'), '0.9.0');
    await installVersion(layout, '0.9.0', path.join(root, 'staging-0.9.0'));
    await installVersion(layout, '2.0.0', path.join(root, 'staging-2.0.0'));
    await fs.rm(path.join(root, 'installs', '1.0.0', 'web', 'kds'), { recursive: true });
    await writePendingUpdate(layout, pending({ deadline: Date.now() - 1 }));
    await finishPendingBoot(layout, pending({ deadline: Date.now() - 1 }), {
      logger: logger(),
      checkReady: async () => false,
      restart,
    });
    expect(await getCurrentVersion(layout)).toBe('0.9.0');
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('a version name with a replacement pattern does not corrupt .env', async () => {
    const to = 'v$&-1';
    await writePendingUpdate(layout, pending({ to: '2.0.0' }));
    await finishPendingBoot(layout, { ...pending({ to: '2.0.0' }), to } as PendingUpdate, {
      logger: logger(),
      checkReady: async () => true,
      restart,
    });
    expect(await fs.readFile(path.join(root, '.env'), 'utf8')).toContain(
      `UPDATE_CURRENT_VERSION=${to}\n`
    );
  });

  it('the readiness probe goes to the address the gateway listens on', async () => {
    expect(readinessHost('0.0.0.0')).toBe('127.0.0.1');
    expect(readinessHost('::')).toBe('127.0.0.1');
    expect(readinessHost(undefined)).toBe('127.0.0.1');
    expect(readinessHost('192.168.1.10')).toBe('192.168.1.10');
    expect(readinessHost('fe80::1')).toBe('[fe80::1]');
    const fetchFn = vi.fn().mockResolvedValue({ ok: true });
    await checkLocalReady(3100, fetchFn as any, '192.168.1.10');
    expect(fetchFn.mock.calls[0][0]).toBe('http://192.168.1.10:3100/health/ready');
  });
});
