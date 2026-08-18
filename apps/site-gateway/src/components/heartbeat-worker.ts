import type { Logger } from '../core/logger.js';

/**
 * Device heartbeat sender (Phase 0 §8 "Device heartbeat (gateway, POS, KDS)" —
 * docs/architecture/deployment-topology.md).
 *
 * Periodically POSTs to cloud-api's `POST /devices/:id/heartbeat` so
 * `devices.last_seen_at` (apps/cloud-api/src/database/schema/index.ts) is refreshed on
 * a regular cadence instead of only once at pairing-code redemption. Central-admin's
 * `CentralDeviceService`/`CentralHealthService` derive ONLINE/OFFLINE from the
 * freshness of that timestamp.
 *
 * Same resilience discipline as OutboxWorker (components/outbox-worker.ts): a failed
 * or unreachable cloud endpoint is logged and retried on the next tick — it must never
 * throw out of the timer callback or crash the gateway process. Unlike the outbox,
 * there is nothing to persist locally on failure: a missed heartbeat is just a missed
 * heartbeat, made up for by the next tick.
 */

export interface HeartbeatWorkerConfig {
  /** `POST` target, e.g. `${CLOUD_API_URL}/devices/${deviceId}/heartbeat`. */
  endpointUrl: string;
  /** Plaintext device credential issued once at pairing-code redemption. */
  credential: string;
  intervalMs?: number;
  requestTimeoutMs?: number;
}

export type FetchLike = typeof fetch;

const DEFAULTS = {
  intervalMs: 45000,
  requestTimeoutMs: 10000,
};

export class HeartbeatWorker {
  private logger: Logger;
  private cfg: Required<HeartbeatWorkerConfig>;
  private fetchFn: FetchLike;
  private running = false;
  private intervalId: NodeJS.Timeout | null = null;
  private beating = false;

  constructor(logger: Logger, config: HeartbeatWorkerConfig, fetchFn: FetchLike = fetch) {
    this.logger = logger;
    this.fetchFn = fetchFn;
    this.cfg = {
      endpointUrl: config.endpointUrl,
      credential: config.credential,
      intervalMs: config.intervalMs ?? DEFAULTS.intervalMs,
      requestTimeoutMs: config.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs,
    };
  }

  start(): void {
    if (this.running) return;

    this.running = true;
    this.logger.info(
      { endpoint: this.cfg.endpointUrl, intervalMs: this.cfg.intervalMs },
      'Heartbeat worker started',
    );

    this.intervalId = setInterval(() => {
      void this.tickOnce().catch((error) => {
        this.logger.error({ err: error }, 'Heartbeat tick threw unexpectedly');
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
    this.logger.info('Heartbeat worker stopped');
  }

  /** Public, awaitable single heartbeat — used by start()'s timer and directly by tests. */
  async tickOnce(): Promise<void> {
    if (this.beating) return; // guard against overlapping runs if a request is slow
    this.beating = true;
    try {
      await this.sendHeartbeat();
    } finally {
      this.beating = false;
    }
  }

  private async sendHeartbeat(): Promise<void> {
    try {
      const response = await this.fetchFn(this.cfg.endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ credential: this.cfg.credential }),
        signal: AbortSignal.timeout(this.cfg.requestTimeoutMs),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`Cloud heartbeat endpoint returned ${response.status}: ${text}`);
      }

      this.logger.debug({ endpoint: this.cfg.endpointUrl }, 'Heartbeat delivered');
    } catch (error) {
      // Cloud unreachable / non-2xx / timeout — log and let the next interval retry.
      // Never throw: a missed heartbeat must not take down the gateway process.
      this.logger.warn(
        { err: error, endpoint: this.cfg.endpointUrl },
        'Failed to deliver heartbeat; will retry next interval',
      );
    }
  }
}
