import type Database from 'better-sqlite3';
import type { Logger } from '../core/logger.js';
import { getLocalConfig } from '../core/local-config.js';
import { inFlightWork } from '../core/in-flight.js';
import {
  ANNOUNCE_ID_KEY,
  ANNOUNCE_SECRET_KEY,
  readClaimCode,
  readClaimPending,
} from './announce-worker.js';

/**
 * Links an unlinked gateway on its own once the owner has typed the claim code it shows.
 *
 * It asks the cloud "was my announcement claimed?" every few seconds, but only while it is
 * unlinked AND either holds a live claim code or the cloud said it was claimed: each "claimed"
 * answer mints a fresh pairing code at the cloud, and the status route is throttled per IP, so
 * polling with neither would only burn both. The claimed flag matters because the code can run out
 * by this gateway's clock after the owner typed it, and no new code comes for a claimed one. A
 * link in flight is never polled over, so one claim cannot start two links.
 *
 * Neither the announcement secret nor any code is ever logged.
 */

const STATUS_PATH = '/api/v1/devices/gateway-claims/status';
export const CLAIM_POLL_INTERVAL_MS = 3_000;
const REQUEST_TIMEOUT_MS = 10_000;

export interface ClaimWatcherConfig {
  db: Database.Database;
  cloudApiUrl: string;
  isLinked: () => boolean;
  /** Redeems the pairing code and restarts the gateway (main.ts wires linkToCloud into it). */
  link: (code: string) => Promise<void>;
  intervalMs?: number;
  /** Shared with POST /api/cloud-link (tryBeginLink): null means another link is running. */
  beginLink?: () => (() => void) | null;
  /** Pause after a failure, so a persistent one does not mint a pairing row every poll. */
  failureBackoffMs?: number;
}

export const CLAIM_FAILURE_BACKOFF_MS = 30_000;

type FetchLike = typeof fetch;

export class ClaimWatcher {
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private retryAfter = 0;

  constructor(
    private readonly logger: Logger,
    private readonly cfg: ClaimWatcherConfig,
    private readonly fetchFn: FetchLike = fetch
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.logger.info('Claim watcher started');
    this.schedule(this.cfg.intervalMs ?? CLAIM_POLL_INTERVAL_MS);
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      void inFlightWork
        .track('claim-watcher', this.tickOnce())
        .catch((err) => this.logger.error({ err: (err as Error)?.message }, 'Claim tick threw'))
        .finally(() => this.schedule(this.cfg.intervalMs ?? CLAIM_POLL_INTERVAL_MS));
    }, delayMs);
    this.timer.unref?.();
  }

  async tickOnce(): Promise<void> {
    // `busy` only stops this watcher's own ticks from overlapping (a slow poll or link). The
    // shared link guard is taken later, just before redeeming, so a routine poll never makes the
    // owner's typed code answer 409.
    if (this.busy || Date.now() < this.retryAfter) return;
    if (this.cfg.isLinked()) return;
    if (!readClaimCode(this.cfg.db) && !readClaimPending(this.cfg.db)) return;
    const announceId = getLocalConfig(this.cfg.db, ANNOUNCE_ID_KEY);
    const secret = getLocalConfig(this.cfg.db, ANNOUNCE_SECRET_KEY);
    if (!announceId || !secret) return;

    this.busy = true;
    let release: (() => void) | null = null;
    try {
      const base = this.cfg.cloudApiUrl.replace(/\/+$/, '');
      const res = await this.fetchFn(`${base}${STATUS_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ announceId, secret }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        this.logger.warn({ status: res.status }, 'The cloud refused the claim status check');
        this.backOff();
        return;
      }
      const body = (await res.json().catch(() => null)) as {
        claimed?: unknown;
        code?: unknown;
      } | null;
      if (body?.claimed !== true || typeof body.code !== 'string' || body.code === '') return;

      // A typed code is being redeemed right now: leave the claim for a later tick.
      release = this.cfg.beginLink ? this.cfg.beginLink() : () => {};
      if (!release) return;

      this.logger.info('Claim code entered by the owner; linking this gateway');
      await this.cfg.link(body.code);
    } catch {
      this.backOff();
      // The message is deliberately dropped: a failed link's error text may quote the code.
      this.logger.warn('Claim check or automatic link failed; will retry');
    } finally {
      this.busy = false;
      release?.();
    }
  }

  /** Each claimed answer mints a pairing row at the cloud, so a persistent failure must not poll fast. */
  private backOff(): void {
    this.retryAfter = Date.now() + (this.cfg.failureBackoffMs ?? CLAIM_FAILURE_BACKOFF_MS);
  }
}
