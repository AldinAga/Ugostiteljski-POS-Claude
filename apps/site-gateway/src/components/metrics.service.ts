import * as client from 'prom-client';
import type Database from 'better-sqlite3';
import { getOutboxStatus } from './outbox-status.js';
import type { PrintJobStatus } from './print/print-queue.service.js';
import type { FiscalDocumentStatus } from './fiscal/fiscalization.service.js';

/**
 * Site Gateway Prometheus metrics.
 *
 * Site Gateway is a per-restaurant local service, not part of the cloud fleet's centralized
 * scrape target -- so unlike `apps/cloud-api`'s `MetricsService` (an injectable NestJS
 * provider), this is a plain class instantiated once in `main.ts` and wired into a Fastify
 * route, following the standard Prometheus "scrape the instance directly" / federation pattern.
 * An operator who wants gateway-level fleet monitoring points Prometheus at this endpoint
 * per-location, the same way they'd point it at cloud-api's `/api/v1/metrics`.
 *
 * Domain gauges (`docs/architecture/deployment-topology.md` §8: sync lag, print queue status,
 * fiscal provider status) are recomputed from SQLite on every scrape via `refresh()` rather
 * than kept up to date by a background poller -- Prometheus already polls this endpoint on its
 * own interval, so a second internal poll loop would just be redundant work between scrapes.
 */
export class MetricsService {
  readonly registry: client.Registry;

  private readonly db: Database.Database;
  private readonly outboxPendingCount: client.Gauge;
  private readonly outboxOldestPendingAgeSeconds: client.Gauge;
  private readonly printJobsByStatus: client.Gauge<'status'>;
  private readonly fiscalDocumentsByStatus: client.Gauge<'status'>;

  private static readonly PRINT_JOB_STATUSES: readonly PrintJobStatus[] = [
    'queued',
    'printing',
    'printed',
    'failed_retryable',
    'failed_terminal',
  ];

  private static readonly FISCAL_DOCUMENT_STATUSES: readonly FiscalDocumentStatus[] = [
    'pending',
    'succeeded',
    'failed_retryable',
    'failed_terminal',
  ];

  constructor(db: Database.Database) {
    this.db = db;
    this.registry = new client.Registry();

    // Default Node.js process metrics: event loop lag, heap/RSS memory, GC pause duration,
    // active handles, etc. -- same one-line call cloud-api's MetricsService uses.
    client.collectDefaultMetrics({ register: this.registry });

    this.outboxPendingCount = new client.Gauge({
      name: 'outbox_pending_count',
      help: 'Number of outbox rows not yet synced to cloud (processed_at IS NULL) -- sync lag indicator',
      registers: [this.registry],
    });

    this.outboxOldestPendingAgeSeconds = new client.Gauge({
      name: 'outbox_oldest_pending_age_seconds',
      help: 'Age in seconds of the oldest unsynced outbox row (0 if none pending) -- sync lag indicator',
      registers: [this.registry],
    });

    this.printJobsByStatus = new client.Gauge({
      name: 'print_jobs_by_status',
      help: 'Number of print_jobs rows currently in each status',
      labelNames: ['status'],
      registers: [this.registry],
    });

    this.fiscalDocumentsByStatus = new client.Gauge({
      name: 'fiscal_documents_by_status',
      help: 'Number of fiscal_documents rows currently in each status',
      labelNames: ['status'],
      registers: [this.registry],
    });
  }

  /** Re-queries current DB state and updates all domain gauges. Called just before each scrape. */
  refresh(): void {
    const outbox = getOutboxStatus(this.db);
    this.outboxPendingCount.set(outbox.pending);
    this.outboxOldestPendingAgeSeconds.set(outbox.oldestPendingAgeSeconds);

    for (const status of MetricsService.PRINT_JOB_STATUSES) {
      const row = this.db
        .prepare('SELECT COUNT(*) as count FROM print_jobs WHERE status = ?')
        .get(status) as { count: number };
      this.printJobsByStatus.set({ status }, row.count);
    }

    for (const status of MetricsService.FISCAL_DOCUMENT_STATUSES) {
      const row = this.db
        .prepare('SELECT COUNT(*) as count FROM fiscal_documents WHERE status = ?')
        .get(status) as { count: number };
      this.fiscalDocumentsByStatus.set({ status }, row.count);
    }
  }

  async getMetricsText(): Promise<string> {
    this.refresh();
    return this.registry.metrics();
  }

  get contentType(): string {
    return this.registry.contentType;
  }
}
