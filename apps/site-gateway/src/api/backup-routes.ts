import type { FastifyInstance } from 'fastify';
import type { BackupResult, BackupStatus } from '../components/snapshot-worker.js';

/** The slice of SnapshotWorker the route uses. */
export interface BackupRunner {
  snapshotOnce(): Promise<BackupResult>;
  status(): BackupStatus;
}

/**
 * "Back up now" for the operator. Admin token ONLY (core/device-auth.ts ADMIN_ONLY_ROUTES): a
 * paired till must not be able to make the gateway copy its whole database. Restoring is
 * deliberately NOT a route -- replacing a live database from an HTTP call is how data gets lost;
 * it is the offline `db:restore` script (database/restore.ts).
 *
 * The answer is honest: 200 only when a verified backup now exists, 409 when one is already
 * running, 500 when it failed (with the same Serbian reason /health shows).
 */
export function registerBackupRoutes(gateway: FastifyInstance, runner: BackupRunner): void {
  gateway.post('/api/backup/run', async (_request, reply) => {
    const result = await runner.snapshotOnce();
    const status = runner.status();
    if (result.ok) return reply.send({ ok: true, ...status });
    if (result.code === 'ALREADY_RUNNING') {
      return reply.status(409).send({
        ok: false,
        code: result.code,
        message: 'Rezervna kopija je već u toku.',
        ...status,
      });
    }
    return reply.status(500).send({ ok: false, code: result.code, ...status });
  });
}
