import type { UpdateChannel, UpdateManifest } from './update-manifest.js';
import {
  verifyManifestWithKeys,
  parseTrustedKeys,
  verifyBundleChecksum,
} from './update-manifest.js';
import type { InstallLayout, ServiceController } from './update-installer.js';
import { backupCurrentInstall, getCurrentVersion, installVersion } from './update-installer.js';
import { clearPendingUpdate, writePendingUpdate } from './pending-update.js';
import { promises as fs } from 'node:fs';

/** How long the restarted gateway gets to answer /health/ready before the update counts as failed. */
const READY_WINDOW_MS = 5 * 60 * 1000;
/** Free space needed, as a multiple of the downloaded bundle: the extracted copy plus the backup. */
const FREE_SPACE_FACTOR = 3;

/**
 * ADR-0021 step 1: "what's latest for my channel" lookup. The real
 * implementation is the device-credential route
 * `POST /devices/:id/update-channel` on cloud-api — deliberately out of scope
 * for this module. This interface is the seam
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

/**
 * Two separate steps on purpose: the caller hashes the downloaded bytes BEFORE anything is
 * unpacked, so an unverified zip never touches the disk as files.
 */
export interface BundleDownloader {
  /** Must throw unless the body is exactly expectedBytes long (Content-Length and real bytes). */
  download(bundleUrl: string, expectedBytes: number): Promise<Buffer>;
  /** Unpacks into a fresh private directory; the caller deletes it when done. */
  extract(bundleBytes: Buffer): Promise<string>;
}

/** Hard ceiling for manifest.bundleBytes; a signed manifest cannot talk the gateway into more. */
export const MAX_BUNDLE_BYTES = 512 * 1024 * 1024;
/** Ceiling for the sum of declared unpacked sizes (zip-bomb guard). */
export const MAX_UNPACKED_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_BUNDLE_ENTRIES = 50000;

const SAFE_VERSION = /^[0-9A-Za-z][0-9A-Za-z._-]*$/;
export function isSafeVersion(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 64 && SAFE_VERSION.test(v) && !v.includes('..');
}

/** https only; plain http is allowed for a local dev server. Throws with a readable reason. */
export function assertSecureUrl(raw: string, what: string): void {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`${what}: neispravan URL`);
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (u.protocol === 'https:' || (u.protocol === 'http:' && local)) return;
  throw new Error(
    `${what} mora biti https (http je dozvoljen samo za localhost): ${u.protocol}//${u.host}`
  );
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
 * force-approve override from an operator screen).
 */
export class AlwaysAllowPreconditionGate {
  async canProceed(): Promise<{ allowed: boolean; reason?: string }> {
    return { allowed: true };
  }
}

export interface PreconditionGate {
  canProceed(): Promise<{ allowed: boolean; reason?: string }>;
}

export type UpdateOutcome =
  | { status: 'up_to_date' }
  | { status: 'skipped'; reason: string }
  // Installed and a restart was requested; whether it came up is decided after the restart.
  | { status: 'restarting'; version: string }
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
  outcomeReporter: OutcomeReporter;
  clock?: Clock;
  /** Free bytes on the installs volume; injectable for tests. */
  freeBytes?: (dir: string) => Promise<number>;
}

async function statfsFreeBytes(dir: string): Promise<number> {
  const s = await fs.statfs(dir);
  return s.bavail * s.bsize;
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

  constructor(private readonly deps: UpdateManagerDeps) {
    this.clock = deps.clock ?? new SystemClock();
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
    const verdict = verifyManifestWithKeys(manifest, parseTrustedKeys(this.deps.trustedPublicKey));
    if (!verdict.ok) return this.fail(manifest.version, verdict.reason);

    // The signature only proves the publisher said it; it must also be the update we asked for.
    // A signed older manifest replayed under a newer name is a downgrade.
    if (!isSafeVersion(manifest.version)) {
      return this.fail(String(manifest.version), 'manifest version is not a safe version string');
    }
    if (manifest.version !== info.latestVersion) {
      return this.fail(
        manifest.version,
        `manifest version ${manifest.version} does not match the offered version ${info.latestVersion}`
      );
    }
    // manifest.version === info.latestVersion, and latestVersion was checked newer than the
    // current one at the top, so "manifest is newer" already holds here.
    const bundleBytesDeclared = manifest.bundleBytes;
    if (
      typeof bundleBytesDeclared !== 'number' ||
      !Number.isSafeInteger(bundleBytesDeclared) ||
      bundleBytesDeclared <= 0 ||
      bundleBytesDeclared > MAX_BUNDLE_BYTES
    ) {
      return this.fail(
        manifest.version,
        `manifest bundleBytes is missing or outside 1..${MAX_BUNDLE_BYTES}`
      );
    }
    try {
      assertSecureUrl(manifest.bundleUrl, 'bundleUrl');
    } catch (err) {
      return this.fail(manifest.version, (err as Error).message);
    }

    // Step 4: size-bounded download, hash the zip bytes, and only then unpack anything.
    let bundleBytes: Buffer;
    try {
      bundleBytes = await this.deps.bundleDownloader.download(
        manifest.bundleUrl,
        bundleBytesDeclared
      );
    } catch (err) {
      return this.fail(manifest.version, `bundle download rejected: ${(err as Error).message}`);
    }
    if (bundleBytes.length !== bundleBytesDeclared) {
      return this.fail(
        manifest.version,
        `bundle size ${bundleBytes.length} does not match manifest bundleBytes ${bundleBytesDeclared}`
      );
    }
    if (!verifyBundleChecksum(bundleBytes, manifest)) {
      return this.fail(manifest.version, 'bundle checksum mismatch');
    }

    // Step 6, disk: a failed measurement defers the update too, it is never skipped silently.
    const needed = bundleBytes.length * FREE_SPACE_FACTOR;
    try {
      const free = await (this.deps.freeBytes ?? statfsFreeBytes)(
        this.deps.installLayout.installsRoot
      );
      if (free < needed) {
        return this.skip(
          `Nedovoljno slobodnog prostora: ${free} B slobodno, potrebno ${needed} B (${FREE_SPACE_FACTOR}x paket)`
        );
      }
    } catch (err) {
      return this.skip(`Slobodan prostor se ne može izmeriti, update se odlaže: ${String(err)}`);
    }

    let bundleDir: string | undefined;
    try {
      try {
        bundleDir = await this.deps.bundleDownloader.extract(bundleBytes);
      } catch (err) {
        return this.fail(manifest.version, `bundle cannot be unpacked: ${(err as Error).message}`);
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

      return await this.installAndVerify(manifest, bundleDir);
    } finally {
      // installVersion copied what it needed; the unpacked staging copy is never kept.
      if (bundleDir) await fs.rm(bundleDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async fail(version: string, reason: string): Promise<UpdateOutcome> {
    const outcome: UpdateOutcome = { status: 'failed', version, reason, rolledBack: false };
    await this.deps.outcomeReporter.reportOutcome(outcome);
    return outcome;
  }

  private async skip(reason: string): Promise<UpdateOutcome> {
    const outcome: UpdateOutcome = { status: 'skipped', reason };
    await this.deps.outcomeReporter.reportOutcome(outcome);
    return outcome;
  }

  private async installAndVerify(
    manifest: UpdateManifest,
    bundleDir: string
  ): Promise<UpdateOutcome> {
    // Step 5
    const previousVersion =
      (await backupCurrentInstall(this.deps.installLayout)) ??
      (await getCurrentVersion(this.deps.installLayout));

    // Steps 8-9 (readiness check, prune, rollback) run in the NEW process after the restart:
    // pending-update.ts, driven by the marker written here before `current` moves.
    if (!previousVersion) {
      const outcome: UpdateOutcome = {
        status: 'failed',
        version: manifest.version,
        reason: 'no current version to roll back to',
        rolledBack: false,
      };
      await this.deps.outcomeReporter.reportOutcome(outcome);
      return outcome;
    }
    await writePendingUpdate(this.deps.installLayout, {
      from: previousVersion,
      to: manifest.version,
      bootCount: 0,
      deadline: Date.now() + READY_WINDOW_MS,
    });

    // Step 7
    try {
      await installVersion(this.deps.installLayout, manifest.version, bundleDir);
    } catch (err) {
      // Nothing moved, so there is nothing for the next boot to verify.
      await clearPendingUpdate(this.deps.installLayout);
      throw err;
    }
    await this.deps.serviceController.restart();

    const outcome: UpdateOutcome = { status: 'restarting', version: manifest.version };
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
