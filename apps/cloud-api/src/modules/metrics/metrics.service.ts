import { Injectable } from '@nestjs/common';
import * as client from 'prom-client';

/**
 * Central Prometheus registry + metric instruments for cloud-api.
 *
 * Kept as a single injectable service (rather than one registry per module)
 * so every consumer — the HTTP metrics middleware, the idempotency
 * interceptor, the auth guards — shares one `client.Registry` and the
 * `/metrics` endpoint returns everything in one scrape.
 */
@Injectable()
export class MetricsService {
  readonly registry: client.Registry;

  private readonly httpRequestDuration: client.Histogram<'method' | 'route' | 'status_code'>;
  private readonly idempotencyReplayCounter: client.Counter<'command_type'>;
  private readonly authFailureCounter: client.Counter<'guard' | 'reason'>;
  private readonly healthStatus: client.Gauge<'check'>;

  constructor() {
    this.registry = new client.Registry();

    // Default Node.js process metrics: event loop lag, heap/RSS memory, GC
    // pause duration, active handles, etc. One-line call per prom-client's
    // own recommended usage.
    client.collectDefaultMetrics({ register: this.registry });

    this.httpRequestDuration = new client.Histogram({
      name: 'http_request_duration_seconds',
      help: 'HTTP request duration in seconds, labeled by method, route, and status code',
      labelNames: ['method', 'route', 'status_code'],
      // Tuned for a typical REST API: sub-10ms to multi-second tail.
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers: [this.registry],
    });

    this.idempotencyReplayCounter = new client.Counter({
      name: 'idempotency_key_replay_total',
      help: 'Count of requests served from a cached Idempotency-Key response, i.e. client retries/double-clicks caught before re-executing the handler',
      labelNames: ['command_type'],
      registers: [this.registry],
    });

    this.authFailureCounter = new client.Counter({
      name: 'auth_failures_total',
      help: 'Count of rejected authentication attempts, labeled by guard and rejection reason (operational signal + early brute-force indicator)',
      labelNames: ['guard', 'reason'],
      registers: [this.registry],
    });

    // Set by HealthController.ready() after each readiness check (GET
    // /health/ready is not scraped by Prometheus, so this gauge is how the
    // last-known readiness result reaches /metrics). 1 = check passed,
    // 0 = failed. `alerts.yml`'s HealthCheckFailing rule reads this.
    this.healthStatus = new client.Gauge({
      name: 'ugpos_health_status',
      help: 'Result of the last readiness check per sub-check (1 = ok, 0 = failing)',
      labelNames: ['check'],
      registers: [this.registry],
    });
  }

  observeHttpRequest(
    method: string,
    route: string,
    statusCode: number,
    durationSeconds: number
  ): void {
    this.httpRequestDuration.observe(
      { method, route, status_code: String(statusCode) },
      durationSeconds
    );
  }

  recordIdempotencyReplay(commandType: string | undefined): void {
    this.idempotencyReplayCounter.inc({ command_type: commandType || 'unknown' });
  }

  recordAuthFailure(guard: string, reason: string): void {
    this.authFailureCounter.inc({ guard, reason });
  }

  setHealthStatus(check: string, ok: boolean): void {
    this.healthStatus.set({ check }, ok ? 1 : 0);
  }

  async getMetricsText(): Promise<string> {
    return this.registry.metrics();
  }

  get contentType(): string {
    return this.registry.contentType;
  }
}
