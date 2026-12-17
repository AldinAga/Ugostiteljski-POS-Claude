import type { Logger } from '../../core/logger.js';
import { inFlightWork } from '../../core/in-flight.js';
import type { StornoThresholdClient } from './storno-threshold-client.js';

/**
 * Pulls the storno approval threshold the owner set in the cloud and writes it onto the local
 * fiscal profile, the same way the gateway pulls the owner's pairing decisions.
 *
 * What it guards:
 *   - Never fake success. The cloud is told "applied" only after the local write returned rows. No
 *     profile for the location, or a write that throws, leaves the version unacknowledged; the
 *     next tick tries again and the cloud keeps offering it.
 *   - A lost acknowledgement is harmless. The cloud offers the same version again, the same value
 *     is written again (idempotent), and the acknowledge is repeated.
 *   - The old value survives every failure. An unreachable cloud, an unreadable answer or a 409
 *     (the cloud already confirmed something newer) never changes the stored threshold.
 *   - Nothing secret in the log: location id, version and amounts only.
 */

/** The write side of FiscalizationService, narrowed to what the puller needs. */
export interface StornoThresholdStore {
  applyStornoThreshold(
    locationId: string,
    thresholdMinor: number,
    tenantId?: string
  ): { written: number; previous: number[] };
}

export interface StornoThresholdPullerDeps {
  client: StornoThresholdClient;
  store: StornoThresholdStore;
  logger: Logger;
  /** The gateway's tenant when known; narrows the write to it. */
  tenantId?: string;
  intervalMs?: number;
}

const DEFAULT_INTERVAL_MS = 60_000;

export class StornoThresholdPuller {
  private readonly client: StornoThresholdClient;
  private readonly store: StornoThresholdStore;
  private readonly logger: Logger;
  private readonly tenantId?: string;
  private readonly intervalMs: number;

  private running = false;
  private ticking = false;
  private timer: NodeJS.Timeout | null = null;
  /** A version the cloud refused to acknowledge (404 or 409); not applied again by this process. */
  private readonly settledVersions = new Set<number>();
  /** A version already logged as unappliable, so the 60 s retry does not repeat the line. */
  private reportedNoProfile = new Set<number>();

  constructor(deps: StornoThresholdPullerDeps) {
    this.client = deps.client;
    this.store = deps.store;
    this.logger = deps.logger;
    this.tenantId = deps.tenantId;
    this.intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  /** Pulls right after the start, then every interval. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.logger.info({ intervalMs: this.intervalMs }, 'Storno threshold puller started');
    this.schedule(0);
  }

  /** A timeout chain, so a slow tick delays the next one instead of piling up behind it. */
  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      void inFlightWork
        .track('storno-threshold-puller', this.tick())
        .catch((error) => {
          this.logger.error({ err: error }, 'Storno threshold puller tick threw unexpectedly');
        })
        .finally(() => this.schedule(this.intervalMs));
    }, delayMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.logger.info('Storno threshold puller stopped');
  }

  async tick(): Promise<void> {
    if (this.ticking) return; // a slow cloud must not let two ticks apply the same version
    this.ticking = true;
    try {
      await this.pullOnce();
    } finally {
      this.ticking = false;
    }
  }

  private async pullOnce(): Promise<void> {
    let pending;
    try {
      pending = await this.client.pending();
    } catch (error) {
      // The last applied value stays; the next tick asks again.
      this.logger.warn(
        { err: error },
        'Storno threshold puller could not reach the cloud; will retry'
      );
      return;
    }
    if (!pending || this.settledVersions.has(pending.version)) return;

    const { locationId, thresholdMinor, version } = pending;
    let written: { written: number; previous: number[] };
    try {
      written = this.store.applyStornoThreshold(locationId, thresholdMinor, this.tenantId);
    } catch (error) {
      this.logger.error(
        { err: error, locationId, version },
        'Could not write the storno threshold; left unacknowledged'
      );
      return;
    }
    if (written.written === 0) {
      if (!this.reportedNoProfile.has(version)) {
        this.reportedNoProfile.add(version);
        this.logger.error(
          { locationId, version },
          'The cloud offers a storno threshold but this gateway has no fiscal profile for that location; left unacknowledged'
        );
      }
      return;
    }
    this.reportedNoProfile.delete(version);
    this.logger.warn(
      {
        audit: 'fiscal_storno_threshold_applied',
        locationId,
        version,
        stornoApprovalThresholdMinor: { from: written.previous, to: thresholdMinor },
        profiles: written.written,
      },
      'Storno approval threshold applied from the cloud'
    );

    let outcome;
    try {
      outcome = await this.client.acknowledge(version);
    } catch (error) {
      // Written but not confirmed: the cloud offers the same version again and it is re-written.
      this.logger.warn(
        { err: error, locationId, version },
        'Storno threshold applied but the acknowledgement did not arrive; will retry'
      );
      return;
    }
    if (outcome !== 'ok') {
      this.settledVersions.add(version);
      this.logger.error(
        { locationId, version, answer: outcome },
        outcome === 'stale'
          ? 'The cloud already confirmed a newer storno threshold version; the local value is kept'
          : 'The cloud does not know this storno threshold version for this location'
      );
    }
  }
}
