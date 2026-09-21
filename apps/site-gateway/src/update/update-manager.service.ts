import type { UpdateChannel, UpdateManifest } from './update-manifest.js';
import { verifyManifestSignature, verifyBundleChecksum } from './update-manifest.js';
import type { InstallLayout, ServiceController } from './update-installer.js';
import {
  backupCurrentInstall,
  getCurrentVersion,
  installVersion,
  pruneOldBackups,
  rollbackTo,
} from './update-installer.js';

/**
 * ADR-0021 step 1: "what's latest for my channel" lookup. The real
 * implementation is `GET /central/devices/:id/update-channel` on the
 * central API — deliberately out of scope for this module (a separate,
 * parallel task owns the central-api endpoint). This interface is the seam
 * a follow-up wires a real HTTP client into.
 */
export interface UpdateInfoProvider {
  fetchLatestVersionInfo(): Promise<{
    channel: UpdateChannel;
    latestVersion: string;
    manifestUrl: string;
  } | null>;
}

/** Fetches and parses manifest.json from a manifestUrl. */
export interface ManifestFetcher {
  fetchManifest(manifestUrl: string): Promise<UpdateManifest>;
}

/** Downloads bundle.zip (already-extracted-to-a-directory result). */
export interface BundleDownloader {
  downloadAndExtract(bundleUrl: string): Promise<{ bundleDir: string; bundleBytes: Buffer }>;
}

/**
 * ADR-0021 step 6 precondition gate. A real implementation needs to query
 * reconciliation/fiscal state ("is anything in flight") — per the ADR's
 * "Negative consequences" section, that plumbing does not exist yet and is
 * explicitly out of scope for this task. This stub always allows, with the
 * TODO below pointing at what a follow-up must implement.
 *
 * TODO(ADR-0021 step 6 / Negative consequences): replace with a real check
 * against active payment/fiscal reconciliation state, disk space (>= 2x
 * bundle size), and the configured maintenance window (with Owner/Admin
 * force-approve override from central-admin-web's device panel).
 */
export class AlwaysAllowPreconditionGate {
  async canProceed(): Promise<{ allowed: boolean; reason?: string }> {
    return { allowed: true };
  }
}

export interface PreconditionGate {
  canProceed(): Promise<{ allowed: boolean; reason?: string }>;
}

/** Post-install health check — ADR-0021 step 8, reuses /health/ready. */
export interface HealthChecker {
  checkReady(): Promise<boolean>;
}

export type UpdateOutcome =
  | { status: 'up_to_date' }
  | { status: 'skipped'; reason: string }
  | { status: 'succeeded'; version: string }
  | { status: 'failed'; version: string; reason: string; rolledBack: boolean };

/** ADR-0021 step 10: report the outcome to the central API (ACK pattern). */
export interface OutcomeReporter {
  reportOutcome(outcome: UpdateOutcome): Promise<void>;
}

export class NoopOutcomeReporter implements OutcomeReporter {
  public readonly reported: UpdateOutcome[] = [];
  async reportOutcome(outcome: UpdateOutcome): Promise<void> {
    this.reported.push(outcome);
  }
}

/** Injectable clock so tests don't depend on wall time. */
export interface Clock {
  now(): Date;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

/**
 * Injectable scheduler — the actual periodic `setInterval` wiring into the
 * app's bootstrap is explicitly OUT of scope for this task (per the task
 * brief). `UpdateManagerService` never calls `setInterval` itself; a caller
 * (the follow-up that wires this into main.ts) supplies a `Scheduler` or
 * simply calls `checkForUpdate()` directly on its own timer.
 */
export interface Scheduler {
  schedule(callback: () => void, intervalMs: number): { cancel(): void };
}

export interface UpdateManagerDeps {
  currentVersion: string;
  installLayout: InstallLayout;
  infoProvider: UpdateInfoProvider;
  manifestFetcher: ManifestFetcher;
  bundleDownloader: BundleDownloader;
  trustedPublicKey: string;
  preconditionGate: PreconditionGate;
  serviceController: ServiceController;
  healthChecker: HealthChecker;
  outcomeReporter: OutcomeReporter;
  clock?: Clock;
  keepBackups?: number;
}

/**
 * Orchestrates ADR-0021's ten-step update flow. Every network/filesystem/
 * process boundary is an injected interface so the flow can be exercised
 * with fakes in unit tests; only `update-installer.ts`'s filesystem
 * operations are real I/O here (against a temp `installLayout.installsRoot`
 * in tests).
 */
export class UpdateManagerService {
  private readonly clock: Clock;
  private readonly keepBackups: number;

  constructor(private readonly deps: UpdateManagerDeps) {
    this.clock = deps.clock ?? new SystemClock();
    this.keepBackups = deps.keepBackups ?? 5;
  }

  /**
   * Runs one full check-and-update cycle. Safe to call repeatedly (e.g. from
   * an external interval) — a no-op result is returned whenever there is
   * nothing to do or preconditions block the attempt.
   */
  async checkForUpdate(): Promise<UpdateOutcome> {
    // Step 1
    const info = await this.deps.infoProvider.fetchLatestVersionInfo();
    if (!info) {
      return { status: 'up_to_date' };
    }
    if (!this.isNewer(info.latestVersion, this.deps.currentVersion)) {
      return { status: 'up_to_date' };
    }

    // Step 6 (checked early and again right before install — cheap to
    // re-check, and a lot can change between "there's an update" and
    // "we're about to swap directories").
    const preflight = await this.deps.preconditionGate.canProceed();
    if (!preflight.allowed) {
      const outcome: UpdateOutcome = {
        status: 'skipped',
        reason: preflight.reason ?? 'precondition gate refused',
      };
      await this.deps.outcomeReporter.reportOutcome(outcome);
      return outcome;
    }

    // Step 2
    const manifest = await this.deps.manifestFetcher.fetchManifest(info.manifestUrl);

    // Step 3
    if (!verifyManifestSignature(manifest, this.deps.trustedPublicKey)) {
      const outcome: UpdateOutcome = {
        status: 'failed',
        version: manifest.version,
        reason: 'manifest signature verification failed',
        rolledBack: false,
      };
      await this.deps.outcomeReporter.reportOutcome(outcome);
      return outcome;
    }

    // Step 4
    const { bundleDir, bundleBytes } = await this.deps.bundleDownloader.downloadAndExtract(
      manifest.bundleUrl
    );
    if (!verifyBundleChecksum(bundleBytes, manifest)) {
      const outcome: UpdateOutcome = {
        status: 'failed',
        version: manifest.version,
        reason: 'bundle checksum mismatch',
        rolledBack: false,
      };
      await this.deps.outcomeReporter.reportOutcome(outcome);
      return outcome;
    }

    // Re-check preconditions right before mutating the install (Step 6).
    const gate = await this.deps.preconditionGate.canProceed();
    if (!gate.allowed) {
      const outcome: UpdateOutcome = {
        status: 'skipped',
        reason: gate.reason ?? 'precondition gate refused',
      };
      await this.deps.outcomeReporter.reportOutcome(outcome);
      return outcome;
    }

    return this.installAndVerify(manifest, bundleDir);
  }

  private async installAndVerify(manifest: UpdateManifest, bundleDir: string): Promise<UpdateOutcome> {
    // Step 5
    const previousVersion =
      (await backupCurrentInstall(this.deps.installLayout)) ??
      (await getCurrentVersion(this.deps.installLayout));

    // Step 7
    await installVersion(this.deps.installLayout, manifest.version, bundleDir);
    await this.deps.serviceController.restart();

    // Step 8
    const healthy = await this.deps.healthChecker.checkReady();

    if (healthy) {
      // Step 9 (SUCCESS)
      await pruneOldBackups(this.deps.installLayout, this.keepBackups);
      const outcome: UpdateOutcome = { status: 'succeeded', version: manifest.version };
      await this.deps.outcomeReporter.reportOutcome(outcome);
      return outcome;
    }

    // Step 9 (FAIL -> automatic rollback)
    let rolledBack = false;
    if (previousVersion) {
      await rollbackTo(this.deps.installLayout, previousVersion);
      await this.deps.serviceController.restart();
      rolledBack = await this.deps.healthChecker.checkReady();
    }

    const outcome: UpdateOutcome = {
      status: 'failed',
      version: manifest.version,
      reason: 'post-install health check failed',
      rolledBack,
    };
    await this.deps.outcomeReporter.reportOutcome(outcome);
    return outcome;
  }

  /** Simple semver-ish comparison: numeric dot-separated segments. */
  private isNewer(candidate: string, current: string): boolean {
    const a = candidate.split('.').map((n) => parseInt(n, 10) || 0);
    const b = current.split('.').map((n) => parseInt(n, 10) || 0);
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
      const ai = a[i] ?? 0;
      const bi = b[i] ?? 0;
      if (ai !== bi) return ai > bi;
    }
    return false;
  }
}
