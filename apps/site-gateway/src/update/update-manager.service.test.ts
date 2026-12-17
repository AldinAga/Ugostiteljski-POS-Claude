import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { UpdateManagerService, NoopOutcomeReporter } from './update-manager.service.js';
import {
  NoopServiceController,
  getCurrentVersion,
  installVersion,
  type InstallLayout,
} from './update-installer.js';
import { readPendingUpdate } from './pending-update.js';
import {
  signManifestPayload,
  type UpdateManifest,
  type UpdateManifestPayload,
} from './update-manifest.js';
import type {
  BundleDownloader,
  ManifestFetcher,
  PreconditionGate,
  UpdateInfoProvider,
} from './update-manager.service.js';

function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
}

async function writeVersionedBundle(dir: string, version: string): Promise<void> {
  await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
  await fs.mkdir(path.join(dir, 'node_modules'), { recursive: true });
  await fs.mkdir(path.join(dir, 'web', 'pos'), { recursive: true });
  await fs.mkdir(path.join(dir, 'web', 'kds'), { recursive: true });
  await fs.writeFile(path.join(dir, 'dist', 'main.js'), '');
  await fs.writeFile(path.join(dir, 'dist', 'boot.js'), '');
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ version }));
}

class AllowGate implements PreconditionGate {
  async canProceed() {
    return { allowed: true };
  }
}

class DenyGate implements PreconditionGate {
  public calls = 0;
  async canProceed() {
    this.calls += 1;
    return { allowed: false, reason: 'reconciliation in flight' };
  }
}

// Every test runs the real installer against a temp dir, so it is bound by filesystem latency, not
// logic (~50 ms idle). Measured with 18 busy loops on 6 cores: single fs.cp / fs.rm / mkdtemp calls
// stalled 4-6 s (libuv threadpool starved), which sank the 5 s default on a loaded CI runner
// (run 49277272641). Faking the fs would stop testing the installer, so the budget is widened
// instead; a real hang still fails, just after 30 s.
describe('UpdateManagerService', { timeout: 30_000 }, () => {
  let root: string;
  let layout: InstallLayout;
  let keyPair: { publicKey: string; privateKey: string };

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'update-manager-test-'));
    layout = { installsRoot: root };
    keyPair = generateKeyPair();
  }, 30_000);

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  }, 30_000);

  function makeManifest(
    bundleBytes: Buffer,
    overrides: Record<string, unknown> = {}
  ): UpdateManifest {
    const payload = {
      version: '2.0.0',
      channel: 'pilot',
      bundleUrl: 'https://updates.example.com/pilot/site-gateway/2.0.0/bundle.zip',
      bundleSha256: crypto.createHash('sha256').update(bundleBytes).digest('hex'),
      bundleBytes: bundleBytes.length,
      publishedAt: new Date().toISOString(),
      keyId: 'test-key',
      ...overrides,
    } as UpdateManifestPayload;
    return { ...payload, signature: signManifestPayload(payload, keyPair.privateKey) };
  }

  const newerInfo: UpdateInfoProvider = {
    async fetchLatestVersionInfo() {
      return { channel: 'pilot', latestVersion: '2.0.0', manifestUrl: 'https://x/manifest.json' };
    },
  };

  /** v1 installed; v2 downloaded and verified, ready for the manager to install. */
  async function setupV1AndV2(
    bundleV2Complete = true,
    manifestOverrides: Record<string, unknown> = {}
  ) {
    const bundleV1 = path.join(root, 'staging-1.0.0');
    await writeVersionedBundle(bundleV1, '1.0.0');
    await installVersion(layout, '1.0.0', bundleV1);

    const bundleV2 = path.join(root, 'staging-2.0.0');
    await writeVersionedBundle(bundleV2, '2.0.0');
    if (!bundleV2Complete) await fs.rm(path.join(bundleV2, 'web'), { recursive: true });
    const bundleBytes = Buffer.from('bundle v2 bytes');
    const manifest = makeManifest(bundleBytes, manifestOverrides);
    const calls = { download: 0, extract: 0 };
    return {
      calls,
      bundleV2,
      manifestFetcher: {
        async fetchManifest() {
          return manifest;
        },
      } as ManifestFetcher,
      bundleDownloader: {
        async download() {
          calls.download += 1;
          return bundleBytes;
        },
        async extract() {
          calls.extract += 1;
          return bundleV2;
        },
      } as BundleDownloader,
    };
  }

  function managerFor(seams: Awaited<ReturnType<typeof setupV1AndV2>>, free = 10 * 1024 * 1024) {
    const reporter = new NoopOutcomeReporter();
    const controller = new NoopServiceController();
    return {
      reporter,
      controller,
      manager: new UpdateManagerService({
        currentVersion: '1.0.0',
        installLayout: layout,
        infoProvider: newerInfo,
        manifestFetcher: seams.manifestFetcher,
        bundleDownloader: seams.bundleDownloader,
        trustedPublicKey: keyPair.publicKey,
        preconditionGate: new AllowGate(),
        serviceController: controller,
        outcomeReporter: reporter,
        freeBytes: async () => free,
      }),
    };
  }

  it('short-circuits and installs nothing when the precondition gate refuses', async () => {
    const bundleV1 = path.join(root, 'staging-1.0.0');
    await writeVersionedBundle(bundleV1, '1.0.0');
    await installVersion(layout, '1.0.0', bundleV1);

    const denyGate = new DenyGate();
    const reporter = new NoopOutcomeReporter();
    const manager = new UpdateManagerService({
      currentVersion: '1.0.0',
      installLayout: layout,
      infoProvider: newerInfo,
      manifestFetcher: {
        async fetchManifest() {
          throw new Error('should not be called: gate must short-circuit before manifest fetch');
        },
      },
      bundleDownloader: {
        async download(): Promise<Buffer> {
          throw new Error('should not be called: gate must short-circuit before download');
        },
        async extract(): Promise<string> {
          throw new Error('should not be called');
        },
      },
      trustedPublicKey: keyPair.publicKey,
      preconditionGate: denyGate,
      serviceController: new NoopServiceController(),
      outcomeReporter: reporter,
    });

    const outcome = await manager.checkForUpdate();

    expect(outcome).toEqual({ status: 'skipped', reason: 'reconciliation in flight' });
    expect(denyGate.calls).toBe(1);
    expect(await getCurrentVersion(layout)).toBe('1.0.0');
    expect(reporter.reported).toEqual([outcome]);
  });

  it('writes the marker, swaps current, asks for the restart and does NOT claim success yet', async () => {
    const seams = await setupV1AndV2();
    const controller = new NoopServiceController();
    const reporter = new NoopOutcomeReporter();
    const manager = new UpdateManagerService({
      currentVersion: '1.0.0',
      installLayout: layout,
      infoProvider: newerInfo,
      ...seams,
      trustedPublicKey: keyPair.publicKey,
      preconditionGate: new AllowGate(),
      serviceController: controller,
      outcomeReporter: reporter,
      freeBytes: async () => 10 * 1024 * 1024,
    });

    const outcome = await manager.checkForUpdate();

    // Only the NEW process, after the restart, can say the update worked (pending-update.ts).
    expect(outcome).toEqual({ status: 'restarting', version: '2.0.0' });
    expect(await getCurrentVersion(layout)).toBe('2.0.0');
    expect(controller.restartCount).toBe(1);
    expect(await readPendingUpdate(layout)).toMatchObject({
      from: '1.0.0',
      to: '2.0.0',
      bootCount: 0,
    });
  });

  it('drops the marker and keeps the old version when the bundle cannot be installed', async () => {
    const seams = await setupV1AndV2(false);
    const controller = new NoopServiceController();
    const manager = new UpdateManagerService({
      currentVersion: '1.0.0',
      installLayout: layout,
      infoProvider: newerInfo,
      ...seams,
      trustedPublicKey: keyPair.publicKey,
      preconditionGate: new AllowGate(),
      serviceController: controller,
      outcomeReporter: new NoopOutcomeReporter(),
      freeBytes: async () => 10 * 1024 * 1024,
    });

    await expect(manager.checkForUpdate()).rejects.toThrow(/incomplete/);

    expect(await readPendingUpdate(layout)).toBeNull();
    expect(await getCurrentVersion(layout)).toBe('1.0.0');
    expect(controller.restartCount).toBe(0);
  });

  it.each([
    ['too little free space', async () => 10, /slobodno|free/i],
    [
      'free space that cannot be measured',
      async () => {
        throw new Error('statfs unsupported');
      },
      /statfs unsupported/,
    ],
  ])('defers the update with an honest reason on %s', async (_name, freeBytes, reason) => {
    const seams = await setupV1AndV2();
    const controller = new NoopServiceController();
    const manager = new UpdateManagerService({
      currentVersion: '1.0.0',
      installLayout: layout,
      infoProvider: newerInfo,
      ...seams,
      trustedPublicKey: keyPair.publicKey,
      preconditionGate: new AllowGate(),
      serviceController: controller,
      outcomeReporter: new NoopOutcomeReporter(),
      freeBytes,
    });

    const outcome = await manager.checkForUpdate();

    expect(outcome).toMatchObject({ status: 'skipped', reason: expect.stringMatching(reason) });
    expect(await getCurrentVersion(layout)).toBe('1.0.0');
    expect(await readPendingUpdate(layout)).toBeNull();
    expect(controller.restartCount).toBe(0);
  });

  // The test bundle is 15 B, so the threshold is 45 B; factor 2 or 4 moves it and fails one side.
  // Two cases, not two full setups in one test, so each gets its own time budget.
  it.each([
    [
      '3x-1 defers',
      44,
      { status: 'skipped', reason: expect.stringMatching(/44 B slobodno, potrebno 45 B/) },
    ],
    ['3x proceeds', 45, { status: 'restarting', version: '2.0.0' }],
  ])('pins the disk gate at exactly 3x the bundle: %s', async (_name, free, expected) => {
    const { manager } = managerFor(await setupV1AndV2(), free);
    expect(await manager.checkForUpdate()).toEqual(expected);
  });

  it('rejects an update whose manifest signature does not verify, without touching the install', async () => {
    const seams = await setupV1AndV2();
    const wrongKeyPair = generateKeyPair();

    const manager = new UpdateManagerService({
      currentVersion: '1.0.0',
      installLayout: layout,
      infoProvider: newerInfo,
      manifestFetcher: seams.manifestFetcher,
      bundleDownloader: {
        async download(): Promise<Buffer> {
          throw new Error('should not be called: signature check happens before download');
        },
        async extract(): Promise<string> {
          throw new Error('should not be called');
        },
      },
      trustedPublicKey: wrongKeyPair.publicKey, // wrong key on purpose
      preconditionGate: new AllowGate(),
      serviceController: new NoopServiceController(),
      outcomeReporter: new NoopOutcomeReporter(),
    });

    const outcome = await manager.checkForUpdate();

    expect(outcome).toEqual({
      status: 'failed',
      version: '2.0.0',
      reason: 'manifest signature verification failed',
      rolledBack: false,
    });
    expect(await getCurrentVersion(layout)).toBe('1.0.0');
  });

  it.each([
    [
      'a manifest version other than the offered one',
      { version: '1.5.0' },
      /does not match the offered version/,
    ],
    ['an unsafe version string', { version: '2.0.0/../../x' }, /not a safe version/],
    ['a version containing ..', { version: '2..0' }, /not a safe version/],
    ['a manifest without bundleBytes', { bundleBytes: undefined }, /bundleBytes is missing/],
    ['a zero bundleBytes', { bundleBytes: 0 }, /bundleBytes is missing or outside/],
    ['a negative bundleBytes', { bundleBytes: -5 }, /bundleBytes is missing or outside/],
    ['an absurd bundleBytes', { bundleBytes: 1e12 }, /bundleBytes is missing or outside/],
    [
      'a plain http bundleUrl',
      { bundleUrl: 'http://updates.example.com/b.zip' },
      /bundleUrl mora biti https/,
    ],
  ])(
    'rejects a signed manifest with %s before downloading anything',
    async (_n, overrides, reason) => {
      const seams = await setupV1AndV2(true, overrides);
      const { manager, reporter, controller } = managerFor(seams);

      const outcome = await manager.checkForUpdate();

      expect(outcome).toMatchObject({
        status: 'failed',
        rolledBack: false,
        reason: expect.stringMatching(reason),
      });
      expect(reporter.reported).toEqual([outcome]);
      expect(seams.calls).toEqual({ download: 0, extract: 0 });
      expect(await getCurrentVersion(layout)).toBe('1.0.0');
      expect(controller.restartCount).toBe(0);
    }
  );

  it('allows plain http for a localhost bundleUrl (dev)', async () => {
    const seams = await setupV1AndV2(true, { bundleUrl: 'http://localhost:9000/b.zip' });
    const { manager } = managerFor(seams);
    expect(await manager.checkForUpdate()).toEqual({ status: 'restarting', version: '2.0.0' });
  });

  it('checks the zip hash BEFORE unpacking: a bad hash never reaches extract', async () => {
    const seams = await setupV1AndV2(true, { bundleSha256: 'a'.repeat(64) });
    const { manager } = managerFor(seams);

    const outcome = await manager.checkForUpdate();

    expect(outcome).toMatchObject({ status: 'failed', reason: 'bundle checksum mismatch' });
    expect(seams.calls).toEqual({ download: 1, extract: 0 });
  });

  it('fails when the downloaded size differs from the signed bundleBytes', async () => {
    const seams = await setupV1AndV2(true, { bundleBytes: 3 });
    // A downloader that ignores the bound and returns more than was signed.
    const { manager } = managerFor(seams);

    const outcome = await manager.checkForUpdate();

    expect(outcome).toMatchObject({
      status: 'failed',
      reason: expect.stringMatching(/does not match manifest bundleBytes/),
    });
    expect(seams.calls.extract).toBe(0);
  });

  it('turns a refused download into a readable failed outcome, not a throw', async () => {
    const seams = await setupV1AndV2();
    seams.bundleDownloader.download = async () => {
      throw new Error('Content-Length 99 does not match');
    };
    const { manager } = managerFor(seams);

    expect(await manager.checkForUpdate()).toMatchObject({
      status: 'failed',
      reason: expect.stringMatching(/bundle download rejected: Content-Length 99/),
    });
  });

  it('reports a failed unpack honestly', async () => {
    const seams = await setupV1AndV2();
    seams.bundleDownloader.extract = async () => {
      throw new Error('zip has too many entries');
    };
    const { manager } = managerFor(seams);

    expect(await manager.checkForUpdate()).toMatchObject({
      status: 'failed',
      reason: expect.stringMatching(/cannot be unpacked: zip has too many entries/),
    });
    expect(await getCurrentVersion(layout)).toBe('1.0.0');
  });

  it('deletes the unpacked staging folder after a successful install', async () => {
    const ok = await setupV1AndV2();
    await managerFor(ok).manager.checkForUpdate();
    await expect(fs.stat(ok.bundleV2)).rejects.toThrow();
  });

  it('deletes the unpacked staging folder when the install fails', async () => {
    const bad = await setupV1AndV2(false);
    await expect(managerFor(bad).manager.checkForUpdate()).rejects.toThrow(/incomplete/);
    await expect(fs.stat(bad.bundleV2)).rejects.toThrow();
  });

  it('reports up_to_date when the latest version is not newer than current', async () => {
    const manager = new UpdateManagerService({
      currentVersion: '1.0.0',
      installLayout: layout,
      infoProvider: {
        async fetchLatestVersionInfo() {
          return {
            channel: 'stable',
            latestVersion: '1.0.0',
            manifestUrl: 'https://x/manifest.json',
          };
        },
      },
      manifestFetcher: {
        async fetchManifest(): Promise<UpdateManifest> {
          throw new Error('should not be called');
        },
      },
      bundleDownloader: {
        async download(): Promise<Buffer> {
          throw new Error('should not be called');
        },
        async extract(): Promise<string> {
          throw new Error('should not be called');
        },
      },
      trustedPublicKey: keyPair.publicKey,
      preconditionGate: new AllowGate(),
      serviceController: new NoopServiceController(),
      outcomeReporter: new NoopOutcomeReporter(),
    });

    expect(await manager.checkForUpdate()).toEqual({ status: 'up_to_date' });
  });
});
