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
import { signManifestPayload, type UpdateManifest, type UpdateManifestPayload } from './update-manifest.js';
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

describe('UpdateManagerService', () => {
  let root: string;
  let layout: InstallLayout;
  let keyPair: { publicKey: string; privateKey: string };

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'update-manager-test-'));
    layout = { installsRoot: root };
    keyPair = generateKeyPair();
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  function makeManifest(bundleBytes: Buffer): UpdateManifest {
    const payload: UpdateManifestPayload = {
      version: '2.0.0',
      channel: 'pilot',
      bundleUrl: 'https://updates.example.com/pilot/site-gateway/2.0.0/bundle.zip',
      bundleSha256: crypto.createHash('sha256').update(bundleBytes).digest('hex'),
      publishedAt: new Date().toISOString(),
      keyId: 'test-key',
    };
    return { ...payload, signature: signManifestPayload(payload, keyPair.privateKey) };
  }

  const newerInfo: UpdateInfoProvider = {
    async fetchLatestVersionInfo() {
      return { channel: 'pilot', latestVersion: '2.0.0', manifestUrl: 'https://x/manifest.json' };
    },
  };

  /** v1 installed; v2 downloaded and verified, ready for the manager to install. */
  async function setupV1AndV2(bundleV2Complete = true) {
    const bundleV1 = path.join(root, 'staging-1.0.0');
    await writeVersionedBundle(bundleV1, '1.0.0');
    await installVersion(layout, '1.0.0', bundleV1);

    const bundleV2 = path.join(root, 'staging-2.0.0');
    await writeVersionedBundle(bundleV2, '2.0.0');
    if (!bundleV2Complete) await fs.rm(path.join(bundleV2, 'web'), { recursive: true });
    const bundleBytes = Buffer.from('bundle v2 bytes');
    const manifest = makeManifest(bundleBytes);
    return {
      manifestFetcher: { async fetchManifest() { return manifest; } } as ManifestFetcher,
      bundleDownloader: {
        async downloadAndExtract() {
          return { bundleDir: bundleV2, bundleBytes };
        },
      } as BundleDownloader,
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
        async downloadAndExtract() {
          throw new Error('should not be called: gate must short-circuit before download');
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
    expect(await readPendingUpdate(layout)).toMatchObject({ from: '1.0.0', to: '2.0.0', bootCount: 0 });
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

  it('rejects an update whose manifest signature does not verify, without touching the install', async () => {
    const seams = await setupV1AndV2();
    const wrongKeyPair = generateKeyPair();

    const manager = new UpdateManagerService({
      currentVersion: '1.0.0',
      installLayout: layout,
      infoProvider: newerInfo,
      manifestFetcher: seams.manifestFetcher,
      bundleDownloader: {
        async downloadAndExtract() {
          throw new Error('should not be called: signature check happens before download');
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

  it('reports up_to_date when the latest version is not newer than current', async () => {
    const manager = new UpdateManagerService({
      currentVersion: '1.0.0',
      installLayout: layout,
      infoProvider: {
        async fetchLatestVersionInfo() {
          return { channel: 'stable', latestVersion: '1.0.0', manifestUrl: 'https://x/manifest.json' };
        },
      },
      manifestFetcher: {
        async fetchManifest(): Promise<UpdateManifest> {
          throw new Error('should not be called');
        },
      },
      bundleDownloader: {
        async downloadAndExtract() {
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
