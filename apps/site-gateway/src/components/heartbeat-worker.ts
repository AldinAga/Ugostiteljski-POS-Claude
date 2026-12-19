import type { Logger } from '../core/logger.js';
import type { TerminalReport } from './terminal-report.js';
import { inFlightWork } from '../core/in-flight.js';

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
 *
 * Cadence is steered by the cloud: it answers with `nextHeartbeatSec` (clamped here to 5-300 s)
 * and, when it is rate limiting this gateway, a 429 with `Retry-After`. The body also reports
 * the gateway's LAN addresses and terminals, and the response lists terminals to remove.
 */

export interface HeartbeatWorkerConfig {
  /** `POST` target, e.g. `${CLOUD_API_URL}/devices/${deviceId}/heartbeat`. */
  endpointUrl: string;
  /** Plaintext device credential issued once at pairing-code redemption. */
  credential: string;
  intervalMs?: number;
  requestTimeoutMs?: number;
  /** Sent as `appVersion`. */
  appVersion?: string;
  /** LAN addresses to advertise; called on every beat so a changed address is picked up. */
  lanUrls?: () => string[];
  /** Terminals to report; the worker itself has no database. */
  terminalReport?: () => TerminalReport;
  /** Applies `revokedTerminalIds` from the response (cloud ids). */
  revokeTerminals?: (cloudIds: string[]) => Promise<void>;
  /** Links offline-paired terminals the cloud lists in `linkedOfflineTerminalIds` (their own ids). */
  linkOfflineTerminals?: (ids: string[]) => Promise<void> | void;
  /** Offline-paired ids this beat reported that the cloud answered WITHOUT listing them. */
  offlineNotLinked?: (ids: string[]) => Promise<void> | void;
  /**
   * The answer's `fiscalLocations` (per location: demo or live), handed over untouched; the callee
   * validates it. Called only when the field is present, so an older cloud changes nothing here.
   */
  applyFiscalLocations?: (raw: unknown) => void;
  /**
   * The cloud revoked this gateway (401 with code DEVICE_REVOKED). The caller records the
   * revoked state; the worker then stops, since the credential will never work again.
   */
  onRevoked?: () => void;
  /**
   * Revokes every local terminal row; called on DEVICE_REVOKED before `onRevoked`. The cloud's
   * cascade already revoked those terminals there, and the gateway's own rows must agree, or a
   * till would keep a credential that this gateway still accepts.
   */
  revokeAllTerminals?: () => Promise<void> | void;
}

export type FetchLike = typeof fetch;

const DEFAULTS = {
  intervalMs: 45000,
  requestTimeoutMs: 10000,
};

const MIN_NEXT_SEC = 5;
const MAX_NEXT_SEC = 300;
/** A 429 never makes the gateway retry sooner than this, whatever Retry-After says. */
const RATE_LIMIT_FLOOR_MS = 45000;

export class HeartbeatWorker {
  private logger: Logger;
  private cfg: HeartbeatWorkerConfig & { intervalMs: number; requestTimeoutMs: number };
  private fetchFn: FetchLike;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private beating = false;
  /** Delay before the next beat; set by each beat from the cloud's answer. */
  private nextDelayMs: number;

  constructor(logger: Logger, config: HeartbeatWorkerConfig, fetchFn: FetchLike = fetch) {
    this.logger = logger;
    this.fetchFn = fetchFn;
    this.cfg = {
      ...config,
      intervalMs: config.intervalMs ?? DEFAULTS.intervalMs,
      requestTimeoutMs: config.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs,
    };
    this.nextDelayMs = this.cfg.intervalMs;
  }

  start(): void {
    if (this.running) return;

    this.running = true;
    this.logger.info(
      { endpoint: this.cfg.endpointUrl, intervalMs: this.cfg.intervalMs },
      'Heartbeat worker started'
    );

    // The first beat goes out at once: after a restart the cloud (and the wizard watching it)
    // should learn the gateway's state and LAN address now, not a whole cadence later.
    this.schedule(0);
  }

  /** A timeout chain, not an interval: the cloud decides how long to wait after each beat. */
  private schedule(delayMs: number = this.nextDelayMs): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      void inFlightWork
        .track('heartbeat-worker', this.tickOnce())
        .catch((error) => {
          this.logger.error({ err: error }, 'Heartbeat tick threw unexpectedly');
        })
        .finally(() => this.schedule());
    }, delayMs);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  stop(): void {
    if (!this.running) return;

    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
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
    // Anything that goes wrong falls back to the configured cadence for the next beat.
    this.nextDelayMs = this.cfg.intervalMs;
    try {
      const report = this.cfg.terminalReport?.();
      const response = await this.fetchFn(this.cfg.endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          credential: this.cfg.credential,
          lanUrls: this.cfg.lanUrls?.(),
          appVersion: this.cfg.appVersion,
          terminals: report?.terminals,
          legacyTerminalCount: report?.legacyTerminalCount,
        }),
        signal: AbortSignal.timeout(this.cfg.requestTimeoutMs),
      });

      if (response.status === 429) {
        // Honour the cloud's rate limit, but never retry sooner than the floor: a bogus or
        // tiny Retry-After must not turn into a hammering loop.
        const retryAfterSec = Number(response.headers.get('retry-after'));
        const retryAfterMs = Number.isFinite(retryAfterSec) ? retryAfterSec * 1000 : 0;
        this.nextDelayMs = Math.max(retryAfterMs, RATE_LIMIT_FLOOR_MS);
      }

      if (response.status === 401) {
        // Only the cloud's code counts, never its wording: a revoked device that presented its
        // valid credential is told so, every other 401 stays the uniform "invalid credential".
        const text = await response.text().catch(() => '');
        let code: unknown;
        try {
          code = (JSON.parse(text) as { code?: unknown } | null)?.code;
        } catch {
          // Not JSON: an ordinary 401.
        }
        if (code === 'DEVICE_REVOKED' && this.cfg.onRevoked) {
          this.logger.warn(
            'The cloud revoked this gateway; heartbeats stop until it is linked again'
          );
          try {
            await this.cfg.revokeAllTerminals?.();
          } catch (error) {
            this.logger.error({ err: error }, 'Failed to revoke the local terminals');
          }
          this.cfg.onRevoked();
          this.stop();
          return;
        }
        throw new Error(`Cloud heartbeat endpoint returned 401: ${text}`);
      }

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`Cloud heartbeat endpoint returned ${response.status}: ${text}`);
      }

      const body = (await response.json().catch(() => null)) as {
        nextHeartbeatSec?: unknown;
        revokedTerminalIds?: unknown;
        linkedOfflineTerminalIds?: unknown;
        fiscalLocations?: unknown;
      } | null;

      const next = body?.nextHeartbeatSec;
      if (typeof next === 'number' && Number.isFinite(next)) {
        this.nextDelayMs = Math.min(Math.max(next, MIN_NEXT_SEC), MAX_NEXT_SEC) * 1000;
      }

      this.logger.debug({ endpoint: this.cfg.endpointUrl }, 'Heartbeat delivered');

      if (body?.fiscalLocations !== undefined && this.cfg.applyFiscalLocations) {
        try {
          this.cfg.applyFiscalLocations(body.fiscalLocations);
        } catch (error) {
          this.logger.error({ err: error }, 'Failed to store the fiscal location state');
        }
      }

      const revoked = Array.isArray(body?.revokedTerminalIds)
        ? body.revokedTerminalIds.filter((id): id is string => typeof id === 'string')
        : [];
      if (revoked.length > 0 && this.cfg.revokeTerminals) {
        try {
          await this.cfg.revokeTerminals(revoked);
        } catch (error) {
          this.logger.error({ err: error }, 'Failed to apply terminal revocations from the cloud');
        }
      }

      const linked = Array.isArray(body?.linkedOfflineTerminalIds)
        ? body.linkedOfflineTerminalIds.filter((id): id is string => typeof id === 'string')
        : [];
      if (linked.length > 0 && this.cfg.linkOfflineTerminals) {
        try {
          await this.cfg.linkOfflineTerminals(linked);
        } catch (error) {
          this.logger.error({ err: error }, 'Failed to link offline-added terminals');
        }
      }

      // Only a delivered, readable answer can say "not listed"; a failed beat never reaches here.
      const notListed = (body ? (report?.terminals ?? []) : [])
        .filter((t) => t.offlinePaired && !linked.includes(t.id))
        .map((t) => t.id);
      if (notListed.length > 0 && this.cfg.offlineNotLinked) {
        try {
          await this.cfg.offlineNotLinked(notListed);
        } catch (error) {
          this.logger.error({ err: error }, 'Failed to note unlinked offline-added terminals');
        }
      }
    } catch (error) {
      // Cloud unreachable / non-2xx / timeout — log and let the next interval retry.
      // Never throw: a missed heartbeat must not take down the gateway process.
      this.logger.warn(
        { err: error, endpoint: this.cfg.endpointUrl },
        'Failed to deliver heartbeat; will retry next interval'
      );
    }
  }
}
