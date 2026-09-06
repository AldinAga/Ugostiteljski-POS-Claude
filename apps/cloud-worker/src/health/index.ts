import type { Queue, Worker } from 'bullmq';
import { databaseConfig, emailConfig, env, pushConfig } from '../config/index.js';
import type { WorkerHealthStatus, QueueMetrics, ProcessingStats } from '../types/jobs.js';

/**
 * Compute health status for a single worker.
 */
export function getWorkerHealth(worker: Worker): WorkerHealthStatus {
  return {
    worker_id: worker.id,
    status: worker.isRunning() ? 'running' : 'paused',
    is_running: worker.isRunning(),
    queue_name: worker.name,
    jobs_completed: 0,
    jobs_failed: 0,
    jobs_processed: 0,
    uptime_seconds: process.uptime(),
  };
}

/**
 * Compute live metrics for a queue.
 */
export async function getQueueMetrics(queue: Queue): Promise<QueueMetrics> {
  const [waiting, active, completed, failed, delayed] = await Promise.all([
    queue.getWaitingCount(),
    queue.getActiveCount(),
    queue.getCompletedCount(),
    queue.getFailedCount(),
    queue.getDelayedCount(),
  ]);

  const paused = await queue.isPaused();

  return {
    queue_name: queue.name,
    waiting,
    active,
    completed,
    failed,
    delayed,
    paused,
    total_jobs: waiting + active + completed + failed + delayed,
    dead_letter_count: failed,
  };
}

/**
 * Compute aggregate processing statistics from queue counters.
 */
export async function getProcessingStats(queue: Queue): Promise<ProcessingStats> {
  const completed = await queue.getCompletedCount();
  const failed = await queue.getFailedCount();
  const total = completed + failed;

  // Estimate average processing time from the most recent completed jobs.
  const recent = await queue.getCompleted(0, 50);
  let avgProcessingTimeMs = 0;
  if (recent.length > 0) {
    const durations = recent
      .map((j) => (j.finishedOn && j.timestamp ? j.finishedOn - j.timestamp : 0))
      .filter((d) => d > 0);
    if (durations.length > 0) {
      avgProcessingTimeMs = durations.reduce((a, b) => a + b, 0) / durations.length;
    }
  }

  const successRate = total > 0 ? (completed / total) * 100 : 100;
  const uptimeMinutes = process.uptime() / 60 || 1;

  return {
    total_processed: total,
    total_completed: completed,
    total_failed: failed,
    success_rate: Math.round(successRate * 100) / 100,
    avg_processing_time_ms: Math.round(avgProcessingTimeMs),
    throughput_per_minute: Math.round(total / uptimeMinutes),
    errors_last_hour: failed,
  };
}

/**
 * Aggregate health snapshot across all queues.
 */
export async function getHealthSnapshot(
  queues: Queue[],
  workers: Worker[]
): Promise<{
  service: string;
  status: 'healthy' | 'degraded';
  uptime_seconds: number;
  workers: WorkerHealthStatus[];
  queues: QueueMetrics[];
  dependencies: {
    database_configured: boolean;
    push_provider: string;
    push_configured: boolean;
    email_provider: string;
    email_configured: boolean;
    /** Present only when something is unconfigured — the honest warning. */
    notes?: string[];
  };
}> {
  const [queueMetrics, workerHealth] = await Promise.all([
    Promise.all(queues.map((q) => getQueueMetrics(q))),
    Promise.all(workers.map((w) => getWorkerHealth(w))),
  ]);

  const failedTotal = queueMetrics.reduce((sum, q) => sum + q.dead_letter_count, 0);

  // Optional dependencies are reported, not hidden: a deployment that never
  // configured push must be able to see that from /healthz instead of
  // wondering why notification_deliveries rows keep coming back 'failed'.
  const pushConfigured = pushConfig.provider !== 'noop';
  const emailConfigured = emailConfig.provider !== 'noop';
  const notes: string[] = [];
  if (!databaseConfig.enabled) {
    notes.push(
      'DATABASE_URL is unset: push and email deliveries cannot be reconciled and will be retried, never marked sent.'
    );
  }
  if (!pushConfigured) {
    notes.push(
      'PUSH_PROVIDER=noop: push notifications are NOT sent; deliveries are recorded as failed.'
    );
  }
  if (!emailConfigured) {
    notes.push(
      'EMAIL_PROVIDER=noop: emails are NOT sent; deliveries are recorded as failed.'
    );
  }

  return {
    service: 'ugostiteljski-pos-cloud-worker',
    status: failedTotal > 0 ? 'degraded' : 'healthy',
    uptime_seconds: process.uptime(),
    workers: workerHealth,
    queues: queueMetrics,
    dependencies: {
      database_configured: databaseConfig.enabled,
      push_provider: pushConfig.provider,
      push_configured: pushConfigured,
      email_provider: emailConfig.provider,
      email_configured: emailConfigured,
      ...(notes.length > 0 ? { notes } : {}),
    },
  };
}

/**
 * Start an HTTP health server exposing /healthz and /readyz.
 */
export function startHealthServer(
  queues: Queue[],
  workers: Worker[]
): { server: ReturnType<typeof import('node:http').createServer>; port: number } {
  const http = require('node:http') as typeof import('node:http');

  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');

    try {
      if (req.url === '/healthz' || req.url === '/') {
        const snapshot = await getHealthSnapshot(queues, workers);
        res.statusCode = 200;
        res.end(JSON.stringify(snapshot, null, 2));
        return;
      }

      if (req.url === '/readyz') {
        const metrics = await Promise.all(queues.map((q) => getQueueMetrics(q)));
        const active = metrics.reduce((s, q) => s + q.active, 0);
        const ready = metrics.every((m) => m.paused === false);
        res.statusCode = ready ? 200 : 503;
        res.end(JSON.stringify({ ready, active_jobs: active }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    } catch (error) {
      res.statusCode = 500;
      res.end(
        JSON.stringify({
          error: error instanceof Error ? error.message : 'unknown error',
        })
      );
    }
  });

  server.listen(env.HEALTH_PORT);
  return { server, port: env.HEALTH_PORT };
}
