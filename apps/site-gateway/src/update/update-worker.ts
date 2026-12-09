import * as fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import AdmZip from 'adm-zip';
import type { Logger } from '../core/logger.js';
import type {
  BundleDownloader,
  ManifestFetcher,
  OutcomeReporter,
  UpdateInfoProvider,
  UpdateOutcome,
} from './update-manager.service.js';
import {
  UpdateManagerService,
  assertSecureUrl,
  isSafeVersion,
  MAX_BUNDLE_ENTRIES,
  MAX_UNPACKED_BYTES,
  type PreconditionGate,
} from './update-manager.service.js';
import type { InstallLayout } from './update-installer.js';
import { ExitServiceController } from './update-installer.js';
import type { UpdateChannel, UpdateManifest } from './update-manifest.js';
import { parseTrustedKeys } from './update-manifest.js';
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
  /** The gateway's shutdown; an update restarts by shutting down with RESTART_EXIT_CODE. */
  shutdown: (signal: string, code?: number) => unknown;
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
    // The device credential goes in this body: never over plain http (localhost dev excepted).
    assertSecureUrl(this.endpointUrl, 'update-channel endpoint');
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
    // Values from the response end up in a URL path: refuse anything that is not a plain version.
    if (
      !isSafeVersion(body.latestVersion) ||
      !['internal', 'pilot', 'stable'].includes(body.channel)
    ) {
      throw new Error('update-channel endpoint returned an unsafe channel or version');
    }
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

/**
 * Downloads bundle.zip into memory with a hard size bound, then (separately, after the caller
 * has hashed it) extracts with adm-zip (pure JS, no native build) into a staging folder under
 * installsRoot, which carries the install's own ACL, instead of the world-writable os.tmpdir().
 */
class HttpBundleDownloader implements BundleDownloader {
  constructor(
    private readonly installsRoot: string,
    private readonly requestTimeoutMs: number,
    private readonly fetchFn: FetchLike,
    private readonly logger: Logger
  ) {}

  async download(bundleUrl: string, expectedBytes: number): Promise<Buffer> {
    const response = await this.fetchFn(bundleUrl, {
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!response.ok) {
      throw new Error(`bundle download returned ${response.status} for ${bundleUrl}`);
    }
    if (typeof response.url === 'string' && response.url)
      assertSecureUrl(response.url, 'bundle redirect');
    const declared = response.headers?.get?.('content-length');
    if (declared != null && Number(declared) !== expectedBytes) {
      throw new Error(
        `Content-Length ${declared} does not match manifest bundleBytes ${expectedBytes}`
      );
    }
    // Count while reading so a lying or endless body stops at the signed size, not at OOM.
    const chunks: Buffer[] = [];
    let total = 0;
    if (response.body) {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        total += chunk.length;
        if (total > expectedBytes)
          throw new Error(`bundle body exceeds manifest bundleBytes ${expectedBytes}`);
        chunks.push(Buffer.from(chunk));
      }
    } else {
      const buf = Buffer.from(await response.arrayBuffer());
      total = buf.length;
      chunks.push(buf);
    }
    if (total !== expectedBytes) {
      throw new Error(`bundle body is ${total} B, manifest bundleBytes is ${expectedBytes}`);
    }
    return Buffer.concat(chunks);
  }

  async extract(bundleBytes: Buffer): Promise<string> {
    // One update runs at a time (UpdateWorker.ticking), so leftovers here are from a crash.
    const stagingRoot = path.join(this.installsRoot, 'staging');
    await fsp.rm(stagingRoot, { recursive: true, force: true });
    await fsp.mkdir(stagingRoot, { recursive: true });
    const dir = await fsp.mkdtemp(path.join(stagingRoot, 'bundle-'));
    try {
      const zip = new AdmZip(bundleBytes);
      const entries = zip.getEntries();
      if (entries.length > MAX_BUNDLE_ENTRIES) {
        throw new Error(`zip has ${entries.length} entries (max ${MAX_BUNDLE_ENTRIES})`);
      }
      let unpacked = 0;
      for (const e of entries) {
        unpacked += e.header.size;
        if (unpacked > MAX_UNPACKED_BYTES) {
          throw new Error(`unpacked size exceeds ${MAX_UNPACKED_BYTES} B`);
        }
        const target = path.resolve(dir, e.entryName);
        if (target !== dir && !target.startsWith(dir + path.sep)) {
          throw new Error(`zip entry escapes the target folder: ${e.entryName}`);
        }
      }
      zip.extractAllTo(dir, true);
      this.logger.debug({ dir, bytes: bundleBytes.length, unpacked }, 'Bundle extracted');
      return dir;
    } catch (err) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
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
    } else if (outcome.status === 'restarting') {
      // Not "succeeded": the restarted gateway reports that itself (pending-update.ts).
      this.logger.info({ outcome }, 'Update installed; restarting to verify it');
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
      bundleDownloader: new HttpBundleDownloader(
        config.installsRoot,
        this.cfg.requestTimeoutMs,
        fetchFn,
        logger
      ),
      trustedPublicKey: config.trustedPublicKey,
      preconditionGate: new ReconciliationPreconditionGate(
        config.db,
        config.installsRoot,
        config.minFreeBytesForUpdate
      ) as PreconditionGate,
      serviceController: new ExitServiceController(config.shutdown),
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
  typeof key === 'string' && parseTrustedKeys(key).size > 0;
