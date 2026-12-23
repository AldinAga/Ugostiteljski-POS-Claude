/**
 * What the gateway does with the cloud's answer to a local kitchen bump
 * (docs/superpowers/specs/2026-12-22-kds-offline-sync-cloud-contract.md, sections 1 and 7).
 *
 * The outbox worker calls onSyncAnswer after it has settled a row, and runs onSnapshotRequired in
 * its own pass from the stored request (not awaited by the poll; replaySnapshotRequests() awaits
 * it). Neither can undo the delivery. A failed `sync_result` write must not stop the snapshot,
 * and a failed snapshot must be on record. onSnapshotRequired is IDEMPOTENT (the worker may call
 * it again after a 5 s timeout or a crash): it moves rows forward only and replaces its marker.
 * A retryable rejection (order_not_found, stale_base_revision) creates a snapshot request but
 * does NOT call onSyncAnswer: that bump is still unanswered, so its pending flag stays set and
 * the snapshot never touches the item (the applier skips pending_sync = 1 rows).
 *
 * - onSyncAnswer: writes the verdict into kds_bump_log.sync_result (the row id IS the event id)
 *   and clears the item's pending flag once no bump of it is still unanswered.
 * - onSnapshotRequired: reads the order from the cloud ONCE and moves the local kitchen rows
 *   FORWARD to what the cloud already knows. Never backwards, and never over a row that still
 *   has a local change the cloud has not answered.
 *
 * LIMIT: only local_kds_items is refreshed. local_orders has no status column to refresh, and the
 * cloud's order-level status is not copied anywhere.
 */

import type Database from 'better-sqlite3';
import type { Logger } from '../../core/logger.js';
import {
  CloudConfigError,
  CloudUnreachableError,
  type CloudOrderClient,
} from '../orders/cloud-order-client.js';
import type { SyncAnswerContext } from '../outbox-worker.js';
import { KDS_BUMP_EVENT_TYPE } from './local-kds.service.js';

export interface KdsSyncHooks {
  /** For OutboxWorkerConfig.isFinalRejection: a retryable-looking `rejected` that will never change. */
  isFinalRejection(eventId: string, reason: string): boolean;
  onSyncAnswer(ctx: SyncAnswerContext): void;
  onSnapshotRequired(ctx: SyncAnswerContext): Promise<void>;
}

/**
 * The cloud's item status mapped onto the local one; null = nothing to apply. The snapshot's item
 * status names (preparing, ready/served, cancelled/voided) are not yet pinned: pinuje #314.
 */
function localStatusFor(cloudStatus: string): 'preparing' | 'ready' | 'cancelled' | null {
  switch (cloudStatus) {
    case 'preparing':
      return 'preparing';
    case 'ready':
    case 'served':
      return 'ready';
    case 'cancelled':
    case 'voided':
      return 'cancelled';
    default:
      return null;
  }
}

/** The local statuses a cloud status may overwrite (forward only). */
const OVERWRITABLE: Record<'preparing' | 'ready' | 'cancelled', string> = {
  preparing: `'queued'`,
  ready: `'queued', 'preparing'`,
  cancelled: `'queued', 'preparing', 'ready'`,
};

const MAX_RESULT_CHARS = 200;
const SNAPSHOT_FETCH_TIMEOUT_MS = 4000;

export function createKdsSyncHooks(deps: {
  db: Database.Database;
  logger: Pick<Logger, 'warn' | 'error'>;
  cloudOrders: Pick<CloudOrderClient, 'snapshot'>;
  now?: () => Date;
}): KdsSyncHooks {
  const { db, logger, cloudOrders } = deps;
  const now = deps.now ?? (() => new Date());

  // The worker may run this hook again for one request (a call that timed out, a crash after it
  // returned): the snapshot marker is REPLACED, never stacked. And a row the cloud has not
  // answered keeps sync_result NULL: a marker there would make the bump look answered and let a
  // later answer for the same item clear its pending flag too early (a retryable rejection
  // re-queues the row and creates a snapshot request without calling onSyncAnswer). The request's
  // own last_error/attempts record the outcome for such a row.
  const appendResult = (eventId: string, text: string) => {
    const row = db
      .prepare(`SELECT sync_result AS r FROM kds_bump_log WHERE id = ?`)
      .get(eventId) as { r: string | null } | undefined;
    if (!row || row.r === null) return;
    const answer = row.r.split(' | snapshot_')[0];
    const marker = ` | ${text.replace(/\s+/g, ' ')}`;
    db.prepare(`UPDATE kds_bump_log SET sync_result = ? WHERE id = ?`).run(
      answer.slice(0, Math.max(0, MAX_RESULT_CHARS - marker.length)) +
        marker.slice(0, MAX_RESULT_CHARS),
      eventId
    );
  };

  /** A bump of a MIRRORED item: it has a log row and no local_kds_items row. */
  const isMirroredBump = (eventId: string): boolean =>
    db
      .prepare(
        `SELECT 1 FROM kds_bump_log b
         WHERE b.id = ? AND NOT EXISTS (SELECT 1 FROM local_kds_items k
                                         WHERE k.tenant_id = b.tenant_id AND k.item_id = b.item_id)`
      )
      .get(eventId) !== undefined;

  return {
    isFinalRejection(eventId, reason) {
      // The order of a mirrored item is on the cloud already (the mirror is the cloud's own board),
      // so `order_not_found` is not "its order has not arrived yet" but "not yours / not there":
      // final. A local item keeps the retry: its order.created may still be on its way.
      if (reason !== 'order_not_found') return false;
      try {
        return isMirroredBump(eventId);
      } catch {
        return false;
      }
    },

    onSyncAnswer(ctx) {
      if (ctx.eventType !== KDS_BUMP_EVENT_TYPE) return;
      const outcome = ctx.outcome === 'held-licence' ? 'held' : ctx.outcome;
      const verdict = ctx.reason ? `${outcome}:${ctx.reason}` : `${outcome}:${ctx.status}`;
      try {
        db.transaction(() => {
          // Replace, not append: a held row is answered again and the last answer is the truth.
          db.prepare(`UPDATE kds_bump_log SET sync_result = ? WHERE id = ?`).run(
            verdict.slice(0, MAX_RESULT_CHARS),
            ctx.eventId
          );
          if (outcome === 'held') return;
          // The cloud applied a bump of a mirrored item: its copy here is stale until the next cloud
          // board, and the overlay (which only lasts while the bump is unanswered) is gone. Move the
          // copy forward so the local board does not jump back in between. Forward only.
          if (
            ctx.outcome === 'delivered' &&
            ctx.status !== 'ignored' &&
            isMirroredBump(ctx.eventId)
          ) {
            const p = ctx.payload as {
              orderItemId?: unknown;
              toStatus?: unknown;
              occurredAt?: unknown;
            };
            const to = p?.toStatus;
            if (typeof p?.orderItemId === 'string' && (to === 'preparing' || to === 'ready')) {
              const below = to === 'ready' ? `'sent', 'preparing'` : `'sent'`;
              db.prepare(
                `UPDATE kds_cloud_mirror_items
                 SET status = ?, ready_at = CASE WHEN ? = 'ready' THEN ? ELSE ready_at END
                 WHERE item_id = ? AND status IN (${below})
                   AND (tenant_id, location_id) IN
                       (SELECT tenant_id, location_id FROM kds_bump_log WHERE id = ?)`
              ).run(
                to,
                to,
                typeof p.occurredAt === 'string' ? p.occurredAt : now().toISOString(),
                p.orderItemId,
                ctx.eventId
              );
            }
          }
          // The cloud is done with this bump (applied or refused): the item is no longer "pending"
          // unless another of its bumps is still waiting for an answer. "Waiting" is a NULL result
          // or a `held:` one (a licence hold: the row is still in the queue and will be sent again).
          db.prepare(
            `UPDATE local_kds_items SET pending_sync = 0
             WHERE pending_sync = 1
               AND (tenant_id, item_id) IN (SELECT tenant_id, item_id FROM kds_bump_log WHERE id = ?)
               AND NOT EXISTS (
                 SELECT 1 FROM kds_bump_log b
                 WHERE b.tenant_id = local_kds_items.tenant_id
                   AND b.item_id = local_kds_items.item_id
                   AND (b.sync_result IS NULL OR b.sync_result LIKE 'held:%')
               )`
          ).run(ctx.eventId);
        })();
      } catch (err) {
        // The delivery stands (the worker already marked the row); only the bookkeeping failed.
        logger.warn({ err, eventId: ctx.eventId }, 'Could not record the cloud answer on the bump');
      }
    },

    async onSnapshotRequired(ctx) {
      if (ctx.eventType !== KDS_BUMP_EVENT_TYPE) return;
      try {
        const scope = db
          .prepare(`SELECT tenant_id FROM kds_bump_log WHERE id = ?`)
          .get(ctx.eventId) as { tenant_id: string } | undefined;
        if (!scope) throw new Error('bump log row not found for this event');

        // Shorter than the worker's 5 s hook timeout, so a slow cloud fails here on its own terms.
        const snapshot = await cloudOrders.snapshot(ctx.aggregateId, {
          timeoutMs: SNAPSHOT_FETCH_TIMEOUT_MS,
        });
        const nowIso = now().toISOString();
        let moved = 0;
        db.transaction(() => {
          for (const item of snapshot.items) {
            const target = localStatusFor(item.status);
            if (!target) continue;
            const cancelled = target === 'cancelled';
            moved += db
              .prepare(
                `UPDATE local_kds_items
                 SET status = ?, local_revision = local_revision + 1, updated_at = ?,
                     ready_at = CASE WHEN ? = 'ready' THEN COALESCE(ready_at, ?) ELSE ready_at END,
                     cancelled_at = CASE WHEN ? THEN ? ELSE cancelled_at END,
                     cancelled_by = CASE WHEN ? THEN 'cloud' ELSE cancelled_by END
                 WHERE tenant_id = ? AND item_id = ? AND local_order_id = ?
                   AND pending_sync = 0 AND status IN (${OVERWRITABLE[target]})`
              )
              .run(
                target,
                nowIso,
                target,
                nowIso,
                cancelled ? 1 : 0,
                nowIso,
                cancelled ? 1 : 0,
                scope.tenant_id,
                item.id,
                ctx.aggregateId
              ).changes;
          }
        })();
        appendResult(ctx.eventId, `snapshot_applied:${moved}`);
      } catch (err) {
        // Honest failure: on record, never reported as applied. The local rows are untouched.
        const reason = err instanceof Error ? err.message : String(err);
        logger.warn({ err, eventId: ctx.eventId }, 'Snapshot after a KDS answer failed');
        try {
          appendResult(ctx.eventId, `snapshot_failed:${reason}`);
        } catch (recordErr) {
          logger.error(
            { err: recordErr, eventId: ctx.eventId },
            'Could not record snapshot failure'
          );
        }
        // The worker marks the request done when this hook returns. A cloud that could not be
        // reached (or refused our credential) is worth another try, so the error goes back to the
        // worker: the request stays pending, is retried within the minute and keeps re-pairing
        // blocked. A refusal about the order itself (404/409) will not change: it is on record and
        // the request ends, otherwise it would hold re-pairing back for good.
        if (err instanceof CloudUnreachableError || err instanceof CloudConfigError) throw err;
      }
    },
  };
}
