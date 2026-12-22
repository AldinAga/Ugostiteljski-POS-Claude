/**
 * What the gateway does with the cloud's answer to a local kitchen bump
 * (docs/superpowers/specs/2026-12-22-kds-offline-sync-cloud-contract.md, sections 1 and 7).
 *
 * The outbox worker calls these two hooks after it has settled a row, and it never lets a throwing
 * hook undo the delivery. They are still written so that each one fails on its own: a failed
 * `sync_result` write must not stop the snapshot, and a failed snapshot must be on record.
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
import type { CloudOrderClient } from '../orders/cloud-order-client.js';
import type { SyncAnswerContext } from '../outbox-worker.js';
import { KDS_BUMP_EVENT_TYPE } from './local-kds.service.js';

export interface KdsSyncHooks {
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

export function createKdsSyncHooks(deps: {
  db: Database.Database;
  logger: Pick<Logger, 'warn' | 'error'>;
  cloudOrders: Pick<CloudOrderClient, 'snapshot'>;
  now?: () => Date;
}): KdsSyncHooks {
  const { db, logger, cloudOrders } = deps;
  const now = deps.now ?? (() => new Date());

  const appendResult = (eventId: string, text: string) =>
    db
      .prepare(
        `UPDATE kds_bump_log SET sync_result = COALESCE(sync_result || ' | ', '') || ? WHERE id = ?`
      )
      .run(text.replace(/\s+/g, ' ').slice(0, MAX_RESULT_CHARS), eventId);

  return {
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
          // The cloud is done with this bump (applied or refused): the item is no longer "pending"
          // unless another of its bumps is still waiting for an answer.
          db.prepare(
            `UPDATE local_kds_items SET pending_sync = 0
             WHERE pending_sync = 1
               AND (tenant_id, item_id) IN (SELECT tenant_id, item_id FROM kds_bump_log WHERE id = ?)
               AND NOT EXISTS (
                 SELECT 1 FROM kds_bump_log b
                 WHERE b.tenant_id = local_kds_items.tenant_id
                   AND b.item_id = local_kds_items.item_id AND b.sync_result IS NULL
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

        const snapshot = await cloudOrders.snapshot(ctx.aggregateId);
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
      }
    },
  };
}
