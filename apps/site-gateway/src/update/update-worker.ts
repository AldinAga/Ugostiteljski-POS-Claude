import * as fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import AdmZip from 'adm-zip';
import type { Logger } from '../core/logger.js';
import type {
  BundleDownloader,
  ManifestFetcher,
  OutcomeReporter,
  UpdateInfoProvider,
  UpdateOutcome,
} from './update-manager.service.js';
import { UpdateManagerService, type PreconditionGate } from './update-manager.service.js';
import type { InstallLayout, ServiceController } from './update-installer.js';
import { NodeWindowsServiceController, NoopServiceController } from './update-installer.js';
import type { UpdateChannel, UpdateManifest } from './update-manifest.js';
import { ReconciliationPreconditionGate } from './reconciliation-precondition-gate.js';
import type Database from 'better-sqlite3';
import { inFlightWork } from '../core/in-flight.js';

/**
 * ADR-0021 field-device update mechanism — the periodic `setInterval` wiring
 * and the real network/filesystem implementations of `UpdateManagerService`'s
 * injected seams. `UpdateManagerService` itself (update-manager.service.ts)
 * stays pure/injectable per its own doc comment; this file is the "follow-up
 * that wires it into main.ts" its interfaces were built for.
 *
 * Mirrors HeartbeatWorker's shape exactly (start/stop/tickOnce, unref'd
 * timer, error-swallowing tick so a bad network response never crashes the
 * gateway process) — same resilience discipline, same reason: an update
 * check is exactly as low-stakes-to-miss as a heartbeat if it fails, and
 * exactly as dangerous to let throw out of a bare timer callback.
 */

export interface UpdateWorkerConfig {
  deviceId: string;
  credential: string;
  updateChannelEndpointUrl: string;
  trustedPublicKey: string;
  installsRoot: string;
  currentVersion: string;
  intervalMs?: number;
  requestTimeoutMs?: number;
  serviceName?: string;
  serviceScriptPath?: string;
  /** Backs the real ReconciliationPreconditionGate (step 6) — the same handle main.ts's
   *  other components already share, not a second connection to the same file. */
  db: Database.Database;
  minFreeBytesForUpdate?: number;
}

export type FetchLike = typeof fetch;

const DEFAULTS = {
  intervalMs: 6 * 60 * 60 * 1000, // 6h, per ADR-0021's own default
  requestTimeoutMs: 30000,
};

/** POSTs {credential} to the device-facing update-channel endpoint (device.controller.ts). */
class HttpUpdateInfoProvider implements UpdateInfoProvider {
  constructor(
    private readonly endpointUrl: string,
    private readonly credential: string,
    private readonly currentVersion: string,
    private readonly requestTimeoutMs: number,
    private readonly fetchFn: FetchLike,
    private readonly logger: Logger
  ) {}

  async fetchLatestVersionInfo(): Promise<{
    channel: UpdateChannel;
    latestVersion: string;
    manifestUrl: string;
  } | null> {
    const response = await this.fetchFn(this.endpointUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ credential: this.credential }),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!response.ok) {
      throw new Error(`update-channel endpoint returned ${response.status}`);
    }
    const body = (await response.json()) as {
      channel: UpdateChannel;
      latestVersion: string | null;
    };
    if (!body.latestVersion || body.latestVersion === this.currentVersion) {
      return null;
    }
    // ADR-0021's manifest URL convention: updates/{channel}/site-gateway/{version}/manifest.json,
    // relative to the same object-storage base the bundle itself is published under. This worker
    // does not know the storage base independently of cloud-api, so it derives the manifest URL
    // from the update-channel endpoint's own origin + a stable path — the release pipeline and
    // this path MUST stay in agreement; a follow-up that adds a real release-manifest feed should
    // have cloud-api return the manifest URL directly instead of this derivation.
    const base = new URL(this.endpointUrl);
    const manifestUrl = `${base.origin}/updates/${body.channel}/site-gateway/${body.latestVersion}/manifest.json`;
    this.logger.debug(
      { channel: body.channel, latestVersion: body.latestVersion, manifestUrl },
      'Update available'
    );
    return { channel: body.channel, latestVersion: body.latestVersion, manifestUrl };
  }
}

class HttpManifestFetcher implements ManifestFetcher {
  constructor(
    private readonly requestTimeoutMs: number,
    private readonly fetchFn: FetchLike
  ) {}

  async fetchManifest(manifestUrl: string): Promise<UpdateManifest> {
    const response = await this.fetchFn(manifestUrl, {
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!response.ok) {
      throw new Error(`manifest fetch returned ${response.status} for ${manifestUrl}`);
    }
    return (await response.json()) as UpdateManifest;
  }
}

/** Downloads bundle.zip to a temp file, extracts it with adm-zip (pure JS, no native build). */
class HttpBundleDownloader implements BundleDownloader {
  constructor(
    private readonly requestTimeoutMs: number,
    private readonly fetchFn: FetchLike,
    private readonly logger: Logger
  ) {}

  async downloadAndExtract(bundleUrl: string): Promise<{ bundleDir: string; bundleBytes: Buffer }> {
    const response = await this.fetchFn(bundleUrl, {
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!response.ok) {
      throw new Error(`bundle download returned ${response.status} for ${bundleUrl}`);
    }
    const bundleBytes = Buffer.from(await response.arrayBuffer());

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pos-update-bundle-'));
    const zip = new AdmZip(bundleBytes);
    zip.extractAllTo(tmpDir, true);
    this.logger.debug(
      { bundleUrl, tmpDir, bytes: bundleBytes.length },
      'Bundle downloaded and extracted'
    );
    return { bundleDir: tmpDir, bundleBytes };
  }
}

/**
 * Reports the outcome by logging it (loudly on failure). ADR-0021 step 10 also
 * wants this ACK'd to the central API so an operator screen
 * can show it — that HTTP call needs its own endpoint (not yet built) and is
 * explicitly deferred; logging is the honest "this is not fake success"
 * baseline per this repo's own conventions, not a stand-in that pretends to
 * be the real reporting path.
 */
class LoggingOutcomeReporter implements OutcomeReporter {
  constructor(private readonly logger: Logger) {}

  async reportOutcome(outcome: UpdateOutcome): Promise<void> {
    if (outcome.status === 'failed') {
      this.logger.error({ outcome }, 'Update failed');
    } else if (outcome.status === 'succeeded') {
      this.logger.info({ outcome }, 'Update succeeded');
    } else {
      this.logger.debug({ outcome }, 'Update check result');
    }
  }
}

export class UpdateWorker {
  private readonly manager: UpdateManagerService;
  private readonly cfg: Required<Pick<UpdateWorkerConfig, 'intervalMs' | 'requestTimeoutMs'>>;
  private running = false;
  private intervalId: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(
    private readonly logger: Logger,
    config: UpdateWorkerConfig,
    fetchFn: FetchLike = fetch
  ) {
    this.cfg = {
      intervalMs: config.intervalMs ?? DEFAULTS.intervalMs,
      requestTimeoutMs: config.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs,
    };

    const installLayout: InstallLayout = { installsRoot: config.installsRoot };
    const serviceController: ServiceController =
      process.platform === 'win32' && config.serviceName && config.serviceScriptPath
        ? new NodeWindowsServiceController(config.serviceName, config.serviceScriptPath)
        : new NoopServiceController();

    this.manager = new UpdateManagerService({
      currentVersion: config.currentVersion,
      installLayout,
      infoProvider: new HttpUpdateInfoProvider(
        config.updateChannelEndpointUrl,
        config.credential,
        config.currentVersion,
        this.cfg.requestTimeoutMs,
        fetchFn,
        logger
      ),
      manifestFetcher: new HttpManifestFetcher(this.cfg.requestTimeoutMs, fetchFn),
      bundleDownloader: new HttpBundleDownloader(this.cfg.requestTimeoutMs, fetchFn, logger),
      trustedPublicKey: config.trustedPublicKey,
      preconditionGate: new ReconciliationPreconditionGate(
        config.db,
        config.installsRoot,
        config.minFreeBytesForUpdate
      ) as PreconditionGate,
      serviceController,
      healthChecker: {
        checkReady: async () => {
          try {
            const res = await fetchFn(`http://127.0.0.1:${process.env.PORT ?? 3100}/health/ready`, {
              signal: AbortSignal.timeout(10000),
            });
            return res.ok;
          } catch {
            return false;
          }
        },
      },
      outcomeReporter: new LoggingOutcomeReporter(logger),
    });
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.logger.info({ intervalMs: this.cfg.intervalMs }, 'Update worker started');

    this.intervalId = setInterval(() => {
      void inFlightWork.track('update-worker', this.tickOnce()).catch((error) => {
        this.logger.error({ err: error }, 'Update tick threw unexpectedly');
      });
    }, this.cfg.intervalMs);
    if (typeof this.intervalId.unref === 'function') {
      this.intervalId.unref();
    }
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.logger.info('Update worker stopped');
  }

  /** Public, awaitable single check-and-update cycle. Never throws (see start()'s catch). */
  async tickOnce(): Promise<UpdateOutcome | undefined> {
    if (this.ticking) return undefined;
    this.ticking = true;
    try {
      return await this.manager.checkForUpdate();
    } catch (error) {
      this.logger.warn({ err: error }, 'Update check failed; will retry next interval');
      return undefined;
    } finally {
      this.ticking = false;
    }
  }
}

/** Default installs root under the Gateway's own data directory. */
export function defaultInstallsRoot(dataDir: string): string {
  const root = path.join(dataDir, 'updates');
  if (!fs.existsSync(root)) {
    fs.mkdirSync(root, { recursive: true });
  }
  return root;
}

// Re-exported so main.ts doesn't need a second import line for the crypto
// check used at wiring time (see main.ts's "no public key configured" guard).
export const hasTrustedPublicKey = (key: string | undefined): key is string =>
  typeof key === 'string' &&
  key.length > 0 &&
  (() => {
    try {
      crypto.createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' });
      return true;
    } catch {
      return false;
    }
  })();
