import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { UpdateManagerService, NoopOutcomeReporter } from './update-manager.service.js';
import { NoopServiceController, type InstallLayout } from './update-installer.js';
import {
  signManifestPayload,
  type UpdateManifest,
  type UpdateManifestPayload,
} from './update-manifest.js';
import type {
  BundleDownloader,
  HealthChecker,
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
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ version }));
  await fs.writeFile(path.join(dir, 'marker.txt'), `version ${version}`);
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

class FixedHealth implements HealthChecker {
  constructor(private readonly result: boolean) {}
  async checkReady() {
    return this.result;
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

  function makeManifest(bundleDir: string, bundleBytes: Buffer): UpdateManifest {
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

  it('short-circuits and installs nothing when the precondition gate refuses', async () => {
    // v1 already installed.
    const bundleV1 = path.join(root, 'staging-1.0.0');
    await writeVersionedBundle(bundleV1, '1.0.0');
    const { installVersion } = await import('./update-installer.js');
    await installVersion(layout, '1.0.0', bundleV1);

    const bundleV2 = path.join(root, 'staging-2.0.0');
    await writeVersionedBundle(bundleV2, '2.0.0');
    const bundleBytes = Buffer.from('irrelevant, gate refuses before this is read');

    const denyGate = new DenyGate();
    const infoProvider: UpdateInfoProvider = {
      async fetchLatestVersionInfo() {
        return { channel: 'pilot', latestVersion: '2.0.0', manifestUrl: 'https://x/manifest.json' };
      },
    };
    const manifestFetcher: ManifestFetcher = {
      async fetchManifest() {
        throw new Error('should not be called: gate must short-circuit before manifest fetch');
      },
    };
    const bundleDownloader: BundleDownloader = {
      async downloadAndExtract() {
        throw new Error('should not be called: gate must short-circuit before download');
      },
    };
    const reporter = new NoopOutcomeReporter();

    const manager = new UpdateManagerService({
      currentVersion: '1.0.0',
      installLayout: layout,
      infoProvider,
      manifestFetcher,
      bundleDownloader,
      trustedPublicKey: keyPair.publicKey,
      preconditionGate: denyGate,
      serviceController: new NoopServiceController(),
      healthChecker: new FixedHealth(true),
      outcomeReporter: reporter,
    });

    const outcome = await manager.checkForUpdate();

    expect(outcome).toEqual({ status: 'skipped', reason: 'reconciliation in flight' });
    expect(denyGate.calls).toBe(1);
    // current must still be v1 — nothing was installed.
    const { getCurrentVersion } = await import('./update-installer.js');
    expect(await getCurrentVersion(layout)).toBe('1.0.0');
    expect(reporter.reported).toEqual([outcome]);

    void bundleBytes; // unused sentinel kept for clarity of intent
  });

  it('installs, restarts and reports success on a healthy post-install check', async () => {
    const bundleV1 = path.join(root, 'staging-1.0.0');
    await writeVersionedBundle(bundleV1, '1.0.0');
    const { installVersion, getCurrentVersion } = await import('./update-installer.js');
    await installVersion(layout, '1.0.0', bundleV1);

    const bundleV2 = path.join(root, 'staging-2.0.0');
    await writeVersionedBundle(bundleV2, '2.0.0');
    const bundleBytes = Buffer.from('bundle v2 bytes');
    const manifest = makeManifest(bundleV2, bundleBytes);

    const controller = new NoopServiceController();
    const reporter = new NoopOutcomeReporter();

    const manager = new UpdateManagerService({
      currentVersion: '1.0.0',
      installLayout: layout,
      infoProvider: {
        async fetchLatestVersionInfo() {
          return {
            channel: 'pilot',
            latestVersion: '2.0.0',
            manifestUrl: 'https://x/manifest.json',
          };
        },
      },
      manifestFetcher: {
        async fetchManifest() {
          return manifest;
        },
      },
      bundleDownloader: {
        async downloadAndExtract() {
          return { bundleDir: bundleV2, bundleBytes };
        },
      },
      trustedPublicKey: keyPair.publicKey,
      preconditionGate: new AllowGate(),
      serviceController: controller,
      healthChecker: new FixedHealth(true),
      outcomeReporter: reporter,
    });

    const outcome = await manager.checkForUpdate();

    expect(outcome).toEqual({ status: 'succeeded', version: '2.0.0' });
    expect(await getCurrentVersion(layout)).toBe('2.0.0');
    expect(controller.restartCount).toBe(1);
    expect(reporter.reported).toEqual([outcome]);
  });

  it('rolls back automatically when the post-install health check fails', async () => {
    const bundleV1 = path.join(root, 'staging-1.0.0');
    await writeVersionedBundle(bundleV1, '1.0.0');
    const { installVersion, getCurrentVersion } = await import('./update-installer.js');
    await installVersion(layout, '1.0.0', bundleV1);

    const bundleV2 = path.join(root, 'staging-2.0.0');
    await writeVersionedBundle(bundleV2, '2.0.0');
    const bundleBytes = Buffer.from('bundle v2 bytes (bad release)');
    const manifest = makeManifest(bundleV2, bundleBytes);

    const controller = new NoopServiceController();
    const reporter = new NoopOutcomeReporter();

    const manager = new UpdateManagerService({
      currentVersion: '1.0.0',
      installLayout: layout,
      infoProvider: {
        async fetchLatestVersionInfo() {
          return {
            channel: 'pilot',
            latestVersion: '2.0.0',
            manifestUrl: 'https://x/manifest.json',
          };
        },
      },
      manifestFetcher: {
        async fetchManifest() {
          return manifest;
        },
      },
      bundleDownloader: {
        async downloadAndExtract() {
          return { bundleDir: bundleV2, bundleBytes };
        },
      },
      trustedPublicKey: keyPair.publicKey,
      preconditionGate: new AllowGate(),
      serviceController: controller,
      // First check (post-v2-install) fails; second (post-rollback) succeeds.
      healthChecker: (() => {
        let call = 0;
        return {
          async checkReady() {
            call += 1;
            return call > 1;
          },
        };
      })(),
      outcomeReporter: reporter,
    });

    const outcome = await manager.checkForUpdate();

    expect(outcome).toEqual({
      status: 'failed',
      version: '2.0.0',
      reason: 'post-install health check failed',
      rolledBack: true,
    });
    expect(await getCurrentVersion(layout)).toBe('1.0.0');
    expect(controller.restartCount).toBe(2); // once for v2, once for rollback restart
    expect(reporter.reported).toEqual([outcome]);
  });

  it('rejects an update whose manifest signature does not verify, without touching the install', async () => {
    const bundleV1 = path.join(root, 'staging-1.0.0');
    await writeVersionedBundle(bundleV1, '1.0.0');
    const { installVersion, getCurrentVersion } = await import('./update-installer.js');
    await installVersion(layout, '1.0.0', bundleV1);

    const bundleV2 = path.join(root, 'staging-2.0.0');
    await writeVersionedBundle(bundleV2, '2.0.0');
    const bundleBytes = Buffer.from('bundle v2 bytes');
    const manifest = makeManifest(bundleV2, bundleBytes);
    const wrongKeyPair = generateKeyPair();

    const manager = new UpdateManagerService({
      currentVersion: '1.0.0',
      installLayout: layout,
      infoProvider: {
        async fetchLatestVersionInfo() {
          return {
            channel: 'pilot',
            latestVersion: '2.0.0',
            manifestUrl: 'https://x/manifest.json',
          };
        },
      },
      manifestFetcher: {
        async fetchManifest() {
          return manifest;
        },
      },
      bundleDownloader: {
        async downloadAndExtract() {
          throw new Error('should not be called: signature check happens before download');
        },
      },
      trustedPublicKey: wrongKeyPair.publicKey, // wrong key on purpose
      preconditionGate: new AllowGate(),
      serviceController: new NoopServiceController(),
      healthChecker: new FixedHealth(true),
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
        async downloadAndExtract() {
          throw new Error('should not be called');
        },
      },
      trustedPublicKey: keyPair.publicKey,
      preconditionGate: new AllowGate(),
      serviceController: new NoopServiceController(),
      healthChecker: new FixedHealth(true),
      outcomeReporter: new NoopOutcomeReporter(),
    });

    expect(await manager.checkForUpdate()).toEqual({ status: 'up_to_date' });
  });
});
