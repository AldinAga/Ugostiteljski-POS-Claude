/**
 * The gateway's own kitchen state (Phase 1 of docs/superpowers/specs/2026-12-22-gateway-local-kds-plan.md).
 *
 * `local_kds_items` is what a kitchen screen needs when the cloud is not there: one row per sent
 * item with a status that only moves forward and a per-ITEM revision. A bump is applied here
 * first, always, even when the cloud works: the screen that tapped shows the new state at once,
 * and an outbox row carries it to the cloud later.
 *
 * THE RULES THAT MATTER
 * ---------------------
 * 1. Claim, do not check-then-write. The status change is one UPDATE guarded by the status AND the
 *    revision that were just read, and its row count is checked. A second screen that tapped the
 *    same item a moment earlier changes zero rows and gets a no-op, not a second event.
 * 2. The status change, the bump log row and the outbox row are ONE transaction. A bump that
 *    cannot queue its event must not change the board, or the screen would show a state the cloud
 *    will never hear about.
 * 3. Every query is scoped by the tenant (and the location) of the authenticated terminal. An item
 *    id from the client is a selector, never an authorisation.
 * 4. The board is decided by ITEM state, not by order state: a paid order stays while its items are
 *    still in the kitchen.
 */

import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Logger } from '../../core/logger.js';
import { clampOccurredAt } from '../../licensing/trusted-clock.js';
import {
  MIRROR_HELD_FAILURE_HOURS,
  MIRROR_MAX_AGE_HOURS,
  OFF_BOARD_KEY,
  forgetCloudBoard,
  forgetCloudExpo,
  forgetCloudStations,
  isMirroredItem,
  findMirrorOrder,
  isOffBoardItem,
  readCloudExpo,
  readCloudStations,
  readMirror,
  writeCloudBoard,
  writeCloudExpo,
  writeCloudStations,
  type CachedExpoOrder,
  type CachedStation,
  type MirrorItemStatus,
} from './kds-cloud-mirror.js';
import type { ExpoItemStatus, ExpoRow } from './kds-local-expo.js';

export type KdsItemStatus = 'queued' | 'preparing' | 'ready' | 'cancelled';
export type KdsBumpTarget = 'preparing' | 'ready';

/** Forward-only order of the statuses a bump can move through (the cloud's KDS_ITEM_TRANSITIONS). */
const RANK: Record<'queued' | 'preparing' | 'ready', number> = {
  queued: 0,
  preparing: 1,
  ready: 2,
};

export const KDS_BUMP_EVENT_TYPE = 'kds.item.bumped.offline';

/** The mirror calls a not-yet-started item `sent`; the rank is the same as `queued`. */
const mirrorRank = (status: string): number =>
  (RANK as Record<string, number | undefined>)[status] ?? 0;

/** How long a finished (ready) item stays on the board, as the cloud's RECALL_WINDOW_SECONDS. */
export const READY_WINDOW_SECONDS = 300;
/** How long a finished local item stays on the offline expo view (the cloud board's 300 s is too short for a pass). */
export const EXPO_READY_WINDOW_SECONDS = 3600;
// There is deliberately no age cut on an open item: the cloud board has none, so a ticket sent
// yesterday and never bumped is still on this board. Only the cloud COPY has a 12 h bound, and that
// is "not refreshed for 12 h" (kds-cloud-mirror.ts MIRROR_MAX_AGE_HOURS), never the item's own age.

/** The authenticated terminal a call comes from. Never read from a body or a query. */
export interface KdsScope {
  tenantId: string;
  locationId: string;
  /** The gateway-local id of the kitchen screen; part of the idempotency key. */
  deviceId: string;
}

export interface KdsItemSeed {
  itemId: string;
  tenantId: string;
  locationId: string;
  localOrderId: string;
  stationId: string | null;
}

export interface BumpInput {
  orderId: string;
  toStatus: KdsBumpTarget;
  employeeId?: string | null;
}

export type BumpResult =
  | { kind: 'accepted'; itemId: string; orderId: string; status: KdsItemStatus; revision: number }
  | { kind: 'noop'; itemId: string; orderId: string; status: KdsItemStatus; revision: number }
  | { kind: 'not_found' }
  | { kind: 'cancelled'; code: 'KDS_ITEM_CANCELLED' }
  /** A mirrored item that is already further along than the tap (bumpMirrored only). */
  | { kind: 'backward'; itemId: string; orderId: string; status: KdsItemStatus };

interface KdsItemRow {
  item_id: string;
  local_order_id: string;
  status: KdsItemStatus;
  local_revision: number;
  station_id: string | null;
  voided: number;
}

export interface LocalKdsServiceOptions {
  /** The trusted clock (`getTrustedNow`), so a set-back wall clock cannot date a bump early. */
  now?: () => Date;
  /** The raw wall clock (clampOccurredAt's `nowWallMs`); a seam for tests. Default: new Date(). */
  localNow?: () => Date;
  /**
   * The trusted floor alone (`TrustedClock.getFloorMs`), never the trusted "now": the lower bound
   * of an event's occurredAt. Absent or null = no lower bound.
   */
  floorMs?: () => number | null;
}

/** Written inside the caller's transaction (LocalOrderService.sendToKitchen): one row per item. */
export function seedKdsItems(db: Database.Database, items: KdsItemSeed[], nowIso: string): void {
  if (items.length === 0) return;
  // INSERT OR IGNORE: a replayed send must not reset a status the kitchen already moved.
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO local_kds_items
       (tenant_id, item_id, location_id, local_order_id, station_id, status, local_revision,
        pending_sync, sent_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'queued', 1, 0, ?, ?)`
  );
  for (const item of items) {
    stmt.run(
      item.tenantId,
      item.itemId,
      item.locationId,
      item.localOrderId,
      item.stationId,
      nowIso,
      nowIso
    );
  }
}

class StaleBumpKey extends Error {}

/**
 * The reason, when a bump's sync_result says the cloud will never apply it: `dead_lettered:` (the
 * outbox gave up, see reconcileDeadLettered) or `rejected:` (the cloud answered no, written by
 * kds-sync-hooks). Null for anything else. The ` | snapshot_` marker the hooks append is not part
 * of the reason.
 */
/** A sync_result without the ` | snapshot_...` marker kds-sync-hooks appends after the answer. */
export function answerPart(syncResult: string | null | undefined): string | null {
  return syncResult == null ? null : syncResult.split(' | snapshot_')[0];
}

export function syncFailureReason(syncResult: string | null | undefined): string | null {
  const prefix = ['dead_lettered:', 'rejected:'].find((p) => syncResult?.startsWith(p));
  if (!prefix || !syncResult) return null;
  // The outbox's own wording for a refused row ("Rejected by the cloud: <code>") is dropped, so the
  // board gets the cloud's short code (item_cancelled, not_found, ...). A "Quarantine: ..." text
  // and any other last_error stay as they are.
  return answerPart(syncResult)!
    .slice(prefix.length)
    .replace(/^Rejected by the cloud: /, '')
    .slice(0, 120);
}

/**
 * What a bump of a MIRRORED item (no local_kds_items row) adds to the cloud's copy of it. Derived
 * from kds_bump_log alone, so replacing the mirror (a fresh cloud board) can never erase it.
 */
export interface MirrorOverlay {
  /** The furthest bump the cloud has not answered (or only held); absent = nothing waiting. */
  pending?: { status: KdsBumpTarget; revision: number; readyAt: string | null };
  /** The item's LATEST bump was refused or ignored by the cloud, and nothing is waiting. */
  failed?: { status: KdsBumpTarget; reason: string };
}

/** Why the cloud will never apply a mirrored bump: the local reasons, plus an `ignored` answer. */
function mirrorFailureReason(syncResult: string | null): string | null {
  // Compare the answer only: the hooks append ' | snapshot_...' after reading the order's snapshot,
  // and the cloud asks for one on every `ignored`.
  if (answerPart(syncResult) === 'delivered:transition_not_allowed')
    return 'transition_not_allowed';
  return syncFailureReason(syncResult);
}

/**
 * The codes kds-web can localise for a HELD (off-board) item. The cloud answers `ignored:
 * transition_not_allowed` for a closed or cancelled order as well as for a plain illegal step and
 * says nothing more, so that code stays as it is; anything else (raw outbox text, a new cloud
 * reason) is `unknown`, never shown as text.
 */
export const HELD_REASONS = [
  'item_cancelled',
  'order_not_found',
  'no_kitchen_ticket',
  'invalid_payload',
  'transition_not_allowed',
] as const;
function heldReason(reason: string): string {
  return (HELD_REASONS as readonly string[]).includes(reason) ? reason : 'unknown';
}

export class LocalKdsService {
  private readonly now: () => Date;
  private readonly localNow: () => Date;
  private readonly floorMs: (() => number | null) | undefined;

  constructor(
    private readonly db: Database.Database,
    private readonly logger: Pick<Logger, 'info' | 'warn'>,
    options: LocalKdsServiceOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.localNow = options.localNow ?? (() => new Date());
    this.floorMs = options.floorMs;
  }

  /** True when this terminal's tenant and location have a kitchen row for the item. */
  itemExists(scope: KdsScope, itemId: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM local_kds_items WHERE tenant_id = ? AND location_id = ? AND item_id = ?`
        )
        .get(scope.tenantId, scope.locationId, itemId) !== undefined
    );
  }

  /** A bump of this item to this status that the cloud has not answered (or only held). */
  private hasUnansweredBump(scope: KdsScope, itemId: string, toStatus: KdsBumpTarget): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM kds_bump_log
           WHERE tenant_id = ? AND item_id = ? AND to_status = ?
             AND (sync_result IS NULL OR sync_result LIKE 'held:%')
           LIMIT 1`
        )
        .get(scope.tenantId, itemId, toStatus) !== undefined
    );
  }

  /** The item's LATEST bump was refused by the cloud or given up on by the outbox. */
  private latestBumpFailed(scope: KdsScope, itemId: string): boolean {
    const latest = this.db
      .prepare(
        `SELECT sync_result FROM kds_bump_log WHERE tenant_id = ? AND item_id = ?
         ORDER BY new_revision DESC LIMIT 1`
      )
      .get(scope.tenantId, itemId) as { sync_result: string | null } | undefined;
    return syncFailureReason(latest?.sync_result ?? null) !== null;
  }

  /**
   * Brings the bump log in line with the outbox rows the worker gave up on, from the board side
   * (the worker never calls onSyncAnswer for a dead-lettered or quarantined row, so without this
   * `pending_sync` would stay 1 for ever and the board would claim the item is ready AND in sync).
   *
   * - A bump whose outbox row is dead-lettered (cloud refused it N times, or the unknown-status
   *   quarantine; the reason is in outbox.last_error) gets sync_result `dead_lettered:<reason>`,
   *   exactly once: the UPDATE only matches a still-unanswered row. The item's pending flag is
   *   cleared unless another of its bumps is still waiting.
   * - The reverse: an operator requeued the row (dead_lettered_at NULL again, not processed): the
   *   bump is unanswered again, so the item is pending again until the cloud answers.
   *
   * DECISION: the local status is NOT reverted. The cook did make the dish; reverting would show a
   * false "preparing", and the cloud's refusal may be about the order (cancelled) rather than the
   * item. The item stays as the kitchen left it and the board says `syncFailed` instead. The
   * status only moves again by a new bump (a re-tap of the same status is a new event, see
   * `reassert`) or by a cloud snapshot, as before: forward-only is untouched.
   * Idempotent, one transaction; a failure here must not take the board down.
   */
  private reconcileDeadLettered(scope: Pick<KdsScope, 'tenantId' | 'locationId'>): void {
    try {
      this.db.transaction(() => {
        const dead = this.db
          .prepare(
            `SELECT b.id, o.last_error
             FROM kds_bump_log b JOIN outbox o ON o.id = b.id
             WHERE b.tenant_id = ? AND b.location_id = ?
               AND (b.sync_result IS NULL OR b.sync_result LIKE 'held:%')
               AND o.dead_lettered_at IS NOT NULL AND o.processed_at IS NULL`
          )
          .all(scope.tenantId, scope.locationId) as Array<{
          id: string;
          last_error: string | null;
        }>;
        for (const row of dead) {
          const reason = (row.last_error ?? 'no reason recorded').replace(/\s+/g, ' ');
          const marked = this.db
            .prepare(
              `UPDATE kds_bump_log SET sync_result = ?
               WHERE id = ? AND (sync_result IS NULL OR sync_result LIKE 'held:%')`
            )
            .run(`dead_lettered:${reason}`.slice(0, 200), row.id).changes;
          if (marked !== 1) continue;
          this.logger.warn(
            { eventId: row.id },
            'A kitchen bump was dead-lettered by the outbox: the cloud never accepted it'
          );
          this.db
            .prepare(
              `UPDATE local_kds_items SET pending_sync = 0
               WHERE pending_sync = 1 AND tenant_id = ?
                 AND item_id IN (SELECT item_id FROM kds_bump_log WHERE id = ?)
                 AND NOT EXISTS (
                   SELECT 1 FROM kds_bump_log b
                   WHERE b.tenant_id = local_kds_items.tenant_id
                     AND b.item_id = local_kds_items.item_id
                     AND (b.sync_result IS NULL OR b.sync_result LIKE 'held:%')
                 )`
            )
            .run(scope.tenantId, row.id);
        }
        // Requeued by an operator: unanswered again, and so is the item.
        const revived = this.db
          .prepare(
            `SELECT b.id FROM kds_bump_log b JOIN outbox o ON o.id = b.id
             WHERE b.tenant_id = ? AND b.location_id = ?
               AND (b.sync_result LIKE 'dead_lettered:%' OR b.sync_result LIKE 'rejected:%')
               AND o.dead_lettered_at IS NULL AND o.processed_at IS NULL`
          )
          .all(scope.tenantId, scope.locationId) as Array<{ id: string }>;
        for (const row of revived) {
          this.db.prepare(`UPDATE kds_bump_log SET sync_result = NULL WHERE id = ?`).run(row.id);
          this.db
            .prepare(
              `UPDATE local_kds_items SET pending_sync = 1
               WHERE tenant_id = ? AND item_id IN (SELECT item_id FROM kds_bump_log WHERE id = ?)`
            )
            .run(scope.tenantId, row.id);
        }
      })();
    } catch (err) {
      this.logger.warn({ err }, 'Could not reconcile dead-lettered kitchen bumps');
    }
  }

  /**
   * The bumps of MIRRORED items (cloud-owned tickets, no local_kds_items row), per item. The log is
   * the only record of them: the mirror copy is replaced on every cloud board answer, so the
   * overlay has to come from here, at read time, for the board to keep showing what was tapped.
   * Only rows that matter are read: the unanswered ones and each item's latest.
   */
  private mirrorOverlays(
    scope: Pick<KdsScope, 'tenantId' | 'locationId'>
  ): Map<string, MirrorOverlay> {
    const rows = this.db
      .prepare(
        `SELECT b.item_id, b.to_status, b.new_revision, b.occurred_at, b.sync_result
         FROM kds_bump_log b
         WHERE b.tenant_id = ? AND b.location_id = ?
           AND NOT EXISTS (SELECT 1 FROM local_kds_items k
                            WHERE k.tenant_id = b.tenant_id AND k.item_id = b.item_id)
           AND (b.sync_result IS NULL OR b.sync_result LIKE 'held:%'
                OR b.new_revision = (SELECT MAX(x.new_revision) FROM kds_bump_log x
                                      WHERE x.tenant_id = b.tenant_id AND x.item_id = b.item_id))
         ORDER BY b.new_revision ASC`
      )
      .all(scope.tenantId, scope.locationId) as Array<{
      item_id: string;
      to_status: KdsBumpTarget;
      new_revision: number;
      occurred_at: string;
      sync_result: string | null;
    }>;
    const byItem = new Map<string, typeof rows>();
    for (const r of rows) byItem.set(r.item_id, [...(byItem.get(r.item_id) ?? []), r]);
    const out = new Map<string, MirrorOverlay>();
    for (const [itemId, list] of byItem) {
      const waiting = list.filter(
        (r) => r.sync_result === null || r.sync_result.startsWith('held:')
      );
      const overlay: MirrorOverlay = {};
      if (waiting.length > 0) {
        // The furthest status wins; a ready bump is also when the item became ready.
        const far = waiting.reduce((a, b) => (RANK[b.to_status] >= RANK[a.to_status] ? b : a));
        overlay.pending = {
          status: far.to_status,
          revision: far.new_revision,
          readyAt: far.to_status === 'ready' ? far.occurred_at : null,
        };
      } else {
        const latest = list[list.length - 1];
        const reason = mirrorFailureReason(latest.sync_result);
        if (reason !== null) overlay.failed = { status: latest.to_status, reason };
      }
      if (overlay.pending || overlay.failed) out.set(itemId, overlay);
    }
    return out;
  }

  /** Items whose local state is ahead of what the cloud has acknowledged. */
  pendingItems(
    scope: Pick<KdsScope, 'tenantId' | 'locationId'>
  ): Array<{ itemId: string; status: KdsItemStatus; revision: number; readyAt: string | null }> {
    this.reconcileDeadLettered(scope);
    const mirrored = [...this.mirrorOverlays(scope)].flatMap(([itemId, o]) =>
      o.pending
        ? [
            {
              itemId,
              status: o.pending.status,
              revision: o.pending.revision,
              readyAt: o.pending.readyAt,
            },
          ]
        : []
    );
    return [...this.localPendingItems(scope), ...mirrored];
  }

  private localPendingItems(
    scope: Pick<KdsScope, 'tenantId' | 'locationId'>
  ): Array<{ itemId: string; status: KdsItemStatus; revision: number; readyAt: string | null }> {
    return (
      this.db
        .prepare(
          `SELECT item_id, status, local_revision, ready_at FROM local_kds_items
           WHERE tenant_id = ? AND location_id = ? AND pending_sync = 1`
        )
        .all(scope.tenantId, scope.locationId) as Array<{
        item_id: string;
        status: KdsItemStatus;
        local_revision: number;
        ready_at: string | null;
      }>
    ).map((r) => ({
      itemId: r.item_id,
      status: r.status,
      revision: r.local_revision,
      readyAt: r.ready_at,
    }));
  }

  /**
   * Items whose LATEST bump the cloud will never apply (rejected or dead-lettered): the overlay
   * flags them on the cloud's board while it still shows an older status. A newer bump replaces
   * the latest one, so the flag clears by itself.
   */
  failedItems(
    scope: Pick<KdsScope, 'tenantId' | 'locationId'>
  ): Array<{ itemId: string; status: KdsItemStatus; reason: string }> {
    this.reconcileDeadLettered(scope);
    const rows = this.db
      .prepare(
        `SELECT k.item_id, k.status,
                (SELECT b.sync_result FROM kds_bump_log b
                  WHERE b.tenant_id = k.tenant_id AND b.item_id = k.item_id
                  ORDER BY b.new_revision DESC LIMIT 1) AS last_sync_result
         FROM local_kds_items k
         WHERE k.tenant_id = ? AND k.location_id = ? AND k.pending_sync = 0
           AND EXISTS (SELECT 1 FROM kds_bump_log x
                        WHERE x.tenant_id = k.tenant_id AND x.item_id = k.item_id
                          AND (x.sync_result LIKE 'dead_lettered:%' OR x.sync_result LIKE 'rejected:%'))`
      )
      .all(scope.tenantId, scope.locationId) as Array<{
      item_id: string;
      status: KdsItemStatus;
      last_sync_result: string | null;
    }>;
    const mirrored = [...this.mirrorOverlays(scope)].flatMap(([itemId, o]) =>
      o.failed ? [{ itemId, status: o.failed.status, reason: o.failed.reason }] : []
    );
    return [
      ...rows.flatMap((r) => {
        const reason = syncFailureReason(r.last_sync_result);
        return reason === null ? [] : [{ itemId: r.item_id, status: r.status, reason }];
      }),
      ...mirrored,
    ];
  }

  /** Local changes the cloud has not acknowledged yet (the overlay the board has to show). */
  pendingSyncCount(scope: Pick<KdsScope, 'tenantId' | 'locationId'>): number {
    this.reconcileDeadLettered(scope);
    return this.countPending(scope);
  }

  private countPending(scope: Pick<KdsScope, 'tenantId' | 'locationId'>): number {
    const local = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM local_kds_items
           WHERE tenant_id = ? AND location_id = ? AND pending_sync = 1`
        )
        .get(scope.tenantId, scope.locationId) as { c: number }
    ).c;
    return local + [...this.mirrorOverlays(scope).values()].filter((o) => o.pending).length;
  }

  private readItem(scope: KdsScope, itemId: string): KdsItemRow | undefined {
    return this.db
      .prepare(
        `SELECT k.item_id, k.local_order_id, k.status, k.local_revision, k.station_id,
                CASE WHEN oi.status = 'voided' THEN 1 ELSE 0 END AS voided
         FROM local_kds_items k
         JOIN local_order_items oi ON oi.id = k.item_id AND oi.local_order_id = k.local_order_id
         WHERE k.tenant_id = ? AND k.location_id = ? AND k.item_id = ?`
      )
      .get(scope.tenantId, scope.locationId, itemId) as KdsItemRow | undefined;
  }

  /**
   * The guarded UPDATE, and nothing else: moves the item only if it is still in `fromStatus` at
   * `baseRevision`. Returns whether this call won. Exposed so the guard is testable on its own.
   */
  claimStatus(
    scope: KdsScope,
    itemId: string,
    fromStatus: KdsItemStatus,
    baseRevision: number,
    toStatus: KdsBumpTarget,
    nowIso: string
  ): boolean {
    const result = this.db
      .prepare(
        `UPDATE local_kds_items
         SET status = ?, local_revision = local_revision + 1, pending_sync = 1,
             started_at = CASE WHEN ? = 'preparing' THEN ? ELSE COALESCE(started_at, ?) END,
             ready_at = CASE WHEN ? = 'ready' THEN ? ELSE ready_at END,
             updated_at = ?
         WHERE tenant_id = ? AND location_id = ? AND item_id = ?
           AND status = ? AND local_revision = ?`
      )
      .run(
        toStatus,
        toStatus,
        nowIso,
        nowIso,
        toStatus,
        nowIso,
        nowIso,
        scope.tenantId,
        scope.locationId,
        itemId,
        fromStatus,
        baseRevision
      );
    return result.changes === 1;
  }

  bump(scope: KdsScope, itemId: string, input: BumpInput): BumpResult {
    const nowIso = this.now().toISOString();
    // The cloud drops an event stamped more than 5 minutes ahead of it. clampOccurredAt keeps the
    // time within wall clock + 5 min and never earlier than the trusted floor (ISO UTC out).
    const occurredAt = new Date(
      clampOccurredAt(
        this.now().getTime(),
        this.localNow().getTime(),
        this.floorMs ? this.floorMs() : null
      )
    ).toISOString();

    const run = this.db.transaction((): BumpResult => {
      const row = this.readItem(scope, itemId);
      // The order id from the body must match the item's own order: a mismatch is "not found",
      // not a hint that the item exists elsewhere.
      if (!row || row.local_order_id !== input.orderId) return { kind: 'not_found' };
      if (row.voided === 1 || row.status === 'cancelled') {
        return { kind: 'cancelled', code: 'KDS_ITEM_CANCELLED' };
      }

      const current = { itemId, orderId: row.local_order_id };
      // Same or further along is not an error: a double tap and the second screen both end here.
      // One exception: the SAME status again, once the cloud has answered the earlier bump. The
      // cloud can move an item backwards on its own (recall, which is never synced offline), and
      // the local row would still say `ready`; a screen showing the item as preparing and tapping
      // ready would otherwise get a noop and the cloud would stay at preparing. So it is a new
      // event with the next revision. While an earlier bump to this status is still unanswered
      // the tap is the double tap it looks like.
      this.reconcileDeadLettered(scope);
      const reassert =
        row.status === input.toStatus && !this.hasUnansweredBump(scope, itemId, input.toStatus);
      // The other exception: the item's latest bump will never be applied by the cloud (refused or
      // dead-lettered), so the local row is ahead of a cloud that never heard it. Any tap is then a
      // new event, in either direction: the board shows the cloud's older status, and a noop would
      // leave the kitchen with a button that does nothing. The outbox's give-up is written to the
      // log only when something looks, so look first.
      const retry = this.latestBumpFailed(scope, itemId);
      if (RANK[row.status] >= RANK[input.toStatus] && !reassert && !retry) {
        return { kind: 'noop', ...current, status: row.status, revision: row.local_revision };
      }

      const baseRevision = row.local_revision;
      if (!this.claimStatus(scope, itemId, row.status, baseRevision, input.toStatus, nowIso)) {
        const fresh = this.readItem(scope, itemId);
        return {
          kind: 'noop',
          ...current,
          status: fresh?.status ?? row.status,
          revision: fresh?.local_revision ?? baseRevision,
        };
      }

      this.logAndQueueBump(scope, {
        orderId: row.local_order_id,
        itemId,
        fromStatus: row.status,
        toStatus: input.toStatus,
        baseRevision,
        employeeId: input.employeeId ?? null,
        occurredAt,
      });

      return {
        kind: 'accepted',
        ...current,
        status: input.toStatus,
        revision: baseRevision + 1,
      };
    });

    try {
      const result = run.immediate();
      if (result.kind === 'accepted') {
        this.logger.info(
          { itemId, toStatus: result.status, revision: result.revision },
          'Kitchen item bumped locally (pending cloud sync)'
        );
      }
      return result;
    } catch (err) {
      if (err instanceof StaleBumpKey) {
        const row = this.readItem(scope, itemId);
        if (!row) return { kind: 'not_found' };
        return {
          kind: 'noop',
          itemId,
          orderId: row.local_order_id,
          status: row.status,
          revision: row.local_revision,
        };
      }
      throw err;
    }
  }

  /**
   * The bump log row and the outbox row of one bump, written together inside the caller's
   * transaction; the log row id IS the outbox row id, which is the eventId the cloud dedupes on.
   * Throws StaleBumpKey when the business key (tenant, device, item, status, base revision) exists.
   */
  private logAndQueueBump(
    scope: KdsScope,
    b: {
      orderId: string;
      itemId: string;
      fromStatus: string;
      toStatus: KdsBumpTarget;
      baseRevision: number;
      employeeId: string | null;
      occurredAt: string;
    }
  ): void {
    const eventId = randomUUID();
    const dedupeKey = [scope.tenantId, scope.deviceId, b.itemId, b.toStatus, b.baseRevision].join(
      ':'
    );
    try {
      this.db
        .prepare(
          `INSERT INTO kds_bump_log
             (id, tenant_id, location_id, device_id, order_id, item_id, from_status, to_status,
              base_revision, new_revision, dedupe_key, employee_id, occurred_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          eventId,
          scope.tenantId,
          scope.locationId,
          scope.deviceId,
          b.orderId,
          b.itemId,
          b.fromStatus,
          b.toStatus,
          b.baseRevision,
          b.baseRevision + 1,
          dedupeKey,
          b.employeeId,
          b.occurredAt
        );
    } catch (err) {
      // The business key was already used: this exact bump exists. The caller undoes its UPDATE.
      if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') throw new StaleBumpKey();
      throw err;
    }

    // Exactly the fields of docs/superpowers/specs/2026-12-22-kds-offline-sync-cloud-contract.md
    // (#314, section 2). The business key is rebuilt by the cloud from the credentials plus
    // these fields, so nothing else is sent. `occurredAt` is the trusted clock, ISO UTC.
    this.db
      .prepare(
        `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
         VALUES (?, 'order', ?, ?, ?)`
      )
      .run(
        eventId,
        b.orderId,
        KDS_BUMP_EVENT_TYPE,
        JSON.stringify({
          orderId: b.orderId,
          orderItemId: b.itemId,
          toStatus: b.toStatus,
          occurredAt: b.occurredAt,
          baseRevision: b.baseRevision,
        })
      );
  }

  /**
   * A bump of a MIRRORED item: a cloud-owned ticket the gateway never sent, so there is no
   * local_kds_items row to move. The tap is queued as the same kds.item.bumped.offline event a local
   * item makes (the cloud applies it by the cloud order and order-item ids, which are what the
   * mirror stores: the board's `orderId` and item `id`) and shown from kds_bump_log (see
   * mirrorOverlays), never written into the mirror copy, which the next cloud board replaces.
   *
   * `baseRevision` is the number of bumps of this item logged here before this one: the cloud's
   * board carries no item revision (nothing to copy), and the cloud only checks it is an integer
   * >= 0. A counter, not a constant, because the log's unique key includes it: a constant 0 would
   * turn the second tap of the same status (after a refusal) into a silent no-op.
   *
   * Runs in one immediate transaction, so two taps cannot both see "nothing waiting".
   */
  bumpMirrored(scope: KdsScope, itemId: string, input: BumpInput): BumpResult {
    const occurredAt = new Date(
      clampOccurredAt(
        this.now().getTime(),
        this.localNow().getTime(),
        this.floorMs ? this.floorMs() : null
      )
    ).toISOString();
    const NAMES = ['queued', 'preparing', 'ready'] as const;

    const run = this.db.transaction((): BumpResult => {
      const oldest = new Date(
        this.now().getTime() - MIRROR_MAX_AGE_HOURS * 3_600_000
      ).toISOString();
      // The same conditions as isMirroredItem, and the body's order must be the one the mirror
      // holds the item under: an item id is a selector, never an authorisation.
      const rows = this.db
        .prepare(
          `SELECT i.order_id, i.status FROM kds_cloud_mirror_items i
           JOIN kds_cloud_mirror_state s
             ON s.tenant_id = i.tenant_id AND s.location_id = i.location_id
            AND s.station_key = i.station_key
           WHERE i.tenant_id = ? AND i.location_id = ? AND i.item_id = ? AND s.last_synced_at >= ?
             AND NOT EXISTS (SELECT 1 FROM local_kds_items k
                              WHERE k.tenant_id = i.tenant_id AND k.location_id = i.location_id
                                AND k.item_id = i.item_id)
             AND COALESCE(json_extract(i.item_json, '$.${OFF_BOARD_KEY}'), 0) = 0`
        )
        .all(scope.tenantId, scope.locationId, itemId, oldest) as Array<{
        order_id: string;
        status: string;
      }>;
      const mine = rows.filter((r) => r.order_id === input.orderId);
      if (mine.length === 0) return { kind: 'not_found' };

      const overlay = this.mirrorOverlays(scope).get(itemId);
      const current = Math.max(
        ...mine.map((r) => mirrorRank(r.status)),
        overlay?.pending ? RANK[overlay.pending.status] : 0
      );
      const shown = { itemId, orderId: input.orderId };
      const statusNow = NAMES[current];
      const revisionNow = overlay?.pending?.revision ?? 0;
      if (RANK[input.toStatus] === current) {
        // Same status again: the double tap (or the cloud already has it). Nothing to queue.
        return { kind: 'noop', ...shown, status: statusNow, revision: revisionNow };
      }
      if (RANK[input.toStatus] < current) {
        return { kind: 'backward', ...shown, status: statusNow };
      }

      const baseRevision = (
        this.db
          .prepare(`SELECT COUNT(*) AS c FROM kds_bump_log WHERE tenant_id = ? AND item_id = ?`)
          .get(scope.tenantId, itemId) as { c: number }
      ).c;
      this.logAndQueueBump(scope, {
        orderId: input.orderId,
        itemId,
        fromStatus: statusNow,
        toStatus: input.toStatus,
        baseRevision,
        employeeId: input.employeeId ?? null,
        occurredAt,
      });
      return {
        kind: 'accepted',
        ...shown,
        status: input.toStatus,
        revision: baseRevision + 1,
      };
    });

    try {
      const result = run.immediate();
      if (result.kind === 'accepted') {
        this.logger.info(
          { itemId, toStatus: result.status, revision: result.revision },
          'Kitchen item of a cloud ticket bumped locally (pending cloud sync)'
        );
      }
      return result;
    } catch (err) {
      if (err instanceof StaleBumpKey) {
        return { kind: 'noop', itemId, orderId: input.orderId, status: 'queued', revision: 0 };
      }
      throw err;
    }
  }

  /**
   * The local board of one location, optionally one station. `stationId` may be several spellings
   * of the SAME station (its code and its cloud id): a row matches any of them.
   */
  board(
    scope: Pick<KdsScope, 'tenantId' | 'locationId'>,
    options: {
      stationId?: string | string[] | null;
      /** The board's `stationId` query as the screen sent it ('' = none): which cloud copy to add. */
      mirrorKey?: string;
      /** Only the items HELD for a refused tap (see heldOrders), not the whole board. */
      heldOnly?: boolean;
    } = {}
  ): LocalBoard {
    const stationKeys = [options.stationId ?? []].flat().filter(Boolean) as string[];
    this.reconcileDeadLettered(scope);
    const now = this.now();
    const nowMs = now.getTime();
    const readyAfter = new Date(nowMs - READY_WINDOW_SECONDS * 1000).toISOString();
    const heldSince = new Date(nowMs - MIRROR_HELD_FAILURE_HOURS * 3_600_000).toISOString();

    // The order's payment state is deliberately absent from this query (V3): a paid order is on
    // the board as long as its items are. Voided items are out.
    const rows = this.db
      .prepare(
        `SELECT k.item_id, k.local_order_id, k.station_id, k.status, k.local_revision,
                k.pending_sync, k.sent_at, k.ready_at, k.cancelled_by,
                (SELECT b.sync_result FROM kds_bump_log b
                  WHERE b.tenant_id = k.tenant_id AND b.item_id = k.item_id
                  ORDER BY b.new_revision DESC LIMIT 1) AS last_sync_result,
                oi.product_name, oi.quantity, oi.note AS item_note, oi.modifiers_json,
                o.type AS order_type, o.guest_count, o.table_id, o.note AS order_note,
                o.local_sequence
         FROM local_kds_items k
         JOIN local_order_items oi ON oi.id = k.item_id AND oi.local_order_id = k.local_order_id
         JOIN local_orders o ON o.id = k.local_order_id
              AND o.tenant_id = k.tenant_id AND o.location_id = k.location_id
         WHERE k.tenant_id = ? AND k.location_id = ?
           AND (oi.status <> 'voided' OR (k.status = 'cancelled' AND k.cancelled_by = 'local'))
           AND ((k.status IN ('queued', 'preparing', 'ready')
                 AND (k.status <> 'ready' OR k.ready_at >= ?))
                -- Cancelled at the till (voidItem) after it was sent: stays struck through for the
                -- hold time, so the kitchen sees the cancel instead of the dish vanishing.
                -- Not a dish that was ready long ago (it already left the board): a late void must not
                -- bring it back for 12 h.
                OR (k.status = 'cancelled' AND k.cancelled_by = 'local' AND k.cancelled_at >= ?
                    AND (k.ready_at IS NULL OR k.ready_at >= ?))
                -- Cancelled in the cloud (by its snapshot) after the kitchen tapped it, and that tap
                -- was refused: the kitchen must still see it, flagged, until the hold runs out.
                OR (k.status = 'cancelled'
                    AND EXISTS (SELECT 1 FROM kds_bump_log b
                                 WHERE b.tenant_id = k.tenant_id AND b.item_id = k.item_id
                                   AND b.occurred_at >= ?
                                   AND b.new_revision = (SELECT MAX(x.new_revision) FROM kds_bump_log x
                                                          WHERE x.tenant_id = b.tenant_id
                                                            AND x.item_id = b.item_id)
                                   AND (b.sync_result LIKE 'rejected:%'
                                        OR b.sync_result LIKE 'dead_lettered:%'
                                        OR b.sync_result LIKE 'delivered:transition_not_allowed%'))))
         ORDER BY k.sent_at ASC, k.item_id ASC`
      )
      .all(
        scope.tenantId,
        scope.locationId,
        readyAfter,
        heldSince,
        readyAfter,
        heldSince
      ) as BoardRow[];

    let unroutedCount = 0;
    let otherStationCount = 0;
    const orders = new Map<string, LocalBoardOrder>();
    for (const r of rows) {
      const held = r.status === 'cancelled';
      if (options.heldOnly && !held) continue;
      // An item the till sent WITHOUT a station (null or empty) must never vanish from the kitchen:
      // it is on EVERY station's board, flagged `unrouted`, with kitchenStation null (kds-web's
      // BoardItem allows null and ignores the extra flag). Any screen can finish it.
      const unrouted = !r.station_id;
      if (unrouted) {
        unroutedCount += 1;
      } else if (stationKeys.length > 0 && !stationKeys.includes(r.station_id!)) {
        // Routed to another station: not this screen's, but counted so the answer accounts for it.
        otherStationCount += 1;
        continue;
      }

      let order = orders.get(r.local_order_id);
      if (!order) {
        // An order the cloud board has shown (taken over from the cloud, or a QR order) keeps the
        // card the kitchen already knows: its number, table and age, not "L-n" and a fresh clock.
        const known = findMirrorOrder(this.db, scope, r.local_order_id);
        order = known
          ? {
              orderId: r.local_order_id,
              orderNumber: known.orderNumber ?? r.local_order_id.slice(0, 8),
              orderNumberPending: false,
              localOnly: false,
              mirrored: true,
              status: known.status ?? 'sent',
              type: known.type ?? r.order_type,
              guestCount: known.guestCount ?? r.guest_count,
              tableId: known.tableId ?? r.table_id,
              tableName: known.tableName ?? null,
              areaName: known.areaName ?? null,
              note: known.note ?? r.order_note,
              openedAt: known.openedAt ?? r.sent_at,
              elapsedSeconds: secondsBetween(known.openedAt ?? r.sent_at, nowMs),
              slaState: 'ok',
              items: [],
              readyItems: [],
              cancelledItems: [],
            }
          : {
              orderId: r.local_order_id,
              // The cloud number does not exist yet; the screen shows the local one and says so.
              orderNumber: `L-${r.local_sequence}`,
              orderNumberPending: true,
              localOnly: true,
              status: 'sent',
              type: r.order_type,
              guestCount: r.guest_count,
              tableId: r.table_id,
              tableName: null,
              areaName: null,
              note: r.order_note,
              openedAt: r.sent_at,
              elapsedSeconds: secondsBetween(r.sent_at, nowMs),
              slaState: 'ok',
              items: [],
              readyItems: [],
              cancelledItems: [],
            };
        orders.set(r.local_order_id, order);
      }
      // A held item is one the cloud cancelled (its snapshot set the row): its own status is
      // `cancelled`, never what the kitchen tapped, so no screen offers a button for it.
      // Its own reason when the till cancelled it: "cancelled in the cloud" would be false here.
      const syncFailed = held
        ? r.cancelled_by === 'local'
          ? 'item_cancelled_at_till'
          : 'item_cancelled'
        : syncFailureReason(r.last_sync_result);
      const item: LocalBoardItem = {
        id: r.item_id,
        productName: r.product_name,
        variantName: null,
        quantity: r.quantity,
        // kds-web calls a not-yet-started item `sent`.
        status: held
          ? 'cancelled'
          : r.status === 'queued'
            ? 'sent'
            : (r.status as 'preparing' | 'ready'),
        ...(held ? { offBoard: true } : {}),
        kitchenStation: r.station_id || null,
        unrouted,
        note: r.item_note,
        seatNumber: null,
        course: null,
        displayOrder: null,
        sentAt: r.sent_at,
        elapsedSeconds: secondsBetween(r.sent_at, nowMs),
        slaState: 'ok',
        modifiers: parseModifiers(r.modifiers_json),
        pendingSync: r.pending_sync === 1,
        // The cloud never accepted the item's latest bump (dead-lettered / quarantined): the state
        // shown is the kitchen's, not the cloud's. Cleared by a new bump or an operator requeue.
        syncFailed: syncFailed !== null,
        syncFailedReason: syncFailed,
        revision: r.local_revision,
      };
      if (r.status === 'ready') {
        order.readyItems.push({ ...item, status: 'ready', readyAt: r.ready_at });
      } else {
        order.items.push(item);
      }
    }

    // What the CLOUD board of this screen showed at its last good answer (QR and cloud-till orders,
    // which no local row exists for). Items that have a local row are not in it: the local row wins.
    const mirror = readMirror(this.db, scope, options.mirrorKey ?? '', {
      nowIso: now.toISOString(),
      readyAfterIso: readyAfter,
    });
    const overlays = this.mirrorOverlays(scope);
    for (const m of mirror.items) {
      const offBoard = m.item[OFF_BOARD_KEY] === true;
      if (options.heldOnly && !offBoard) continue;
      const overlay = overlays.get(m.itemId);
      // Off the cloud board and nothing refused (only a tap still waiting for its answer): the cloud
      // does not list it, so it is not shown; the answer will either drop it or flag it.
      if (offBoard && !overlay?.failed) continue;
      let order = orders.get(m.orderId);
      if (!order) {
        const o = m.order;
        order = {
          orderId: m.orderId,
          orderNumber: o.orderNumber ?? m.orderId.slice(0, 8),
          orderNumberPending: false,
          localOnly: false,
          mirrored: true,
          status: o.status,
          type: o.type,
          guestCount: o.guestCount,
          tableId: o.tableId,
          tableName: o.tableName,
          areaName: o.areaName,
          note: o.note,
          openedAt: o.openedAt,
          elapsedSeconds: secondsBetween(o.openedAt, nowMs),
          slaState: 'ok',
          items: [],
          readyItems: [],
          cancelledItems: [],
        };
        orders.set(m.orderId, order);
      }
      // A bump tapped here on this cloud-owned item and not yet answered goes over the cloud's copy
      // (forward only), marked not-yet-sent; a refused one is flagged but leaves the copy's status.
      const ahead =
        overlay?.pending !== undefined && RANK[overlay.pending.status] > mirrorRank(m.status);
      const refused =
        // An item the cloud board no longer lists (cancelled there) is flagged whatever its copy
        // says: the cloud will never hear the tap, and there is no newer cloud status to defer to.
        overlay?.failed !== undefined &&
        (offBoard || RANK[overlay.failed.status] > mirrorRank(m.status))
          ? overlay.failed
          : null;
      const shownStatus: MirrorItemStatus = ahead ? overlay!.pending!.status : m.status;
      const item: LocalBoardItem = {
        id: m.itemId,
        productName: m.item.productName,
        variantName: m.item.variantName,
        quantity: m.item.quantity,
        // An off-board item is inactive whatever its stale copy says (a 'sent' one would show Start).
        status: offBoard ? 'cancelled' : shownStatus,
        ...(offBoard ? { offBoard: true } : {}),
        kitchenStation: m.item.kitchenStation,
        unrouted: !m.item.kitchenStation,
        note: m.item.note,
        seatNumber: m.item.seatNumber,
        course: m.item.course,
        displayOrder: m.item.displayOrder,
        sentAt: m.sentAt,
        elapsedSeconds: secondsBetween(m.sentAt, nowMs),
        // The cloud's SLA thresholds are not known here, and a frozen "warning" would lie.
        slaState: 'ok',
        modifiers: m.item.modifiers,
        pendingSync: overlay?.pending !== undefined,
        syncFailed: refused !== null,
        syncFailedReason: refused ? (offBoard ? heldReason(refused.reason) : refused.reason) : null,
        // The cloud's board has no item revision; the bump counter is the only one there is.
        revision: ahead && !offBoard ? overlay!.pending!.revision : 0,
        mirrored: true,
      };
      if (offBoard) {
        order.items.push(item);
      } else if (shownStatus === 'ready') {
        const readyAt = ahead ? (overlay!.pending!.readyAt ?? m.readyAt) : m.readyAt;
        order.readyItems.push({ ...item, status: 'ready', readyAt });
      } else {
        order.items.push(item);
      }
    }
    // The cloud board lists an order's items by course, then display order; the mirror reads by sent
    // time, so re-sort the orders it fed (stable: ties keep sent order, local rows have null = 0).
    const byCourse = (a: LocalBoardItem, b: LocalBoardItem) =>
      (a.course ?? 0) - (b.course ?? 0) || (a.displayOrder ?? 0) - (b.displayOrder ?? 0);
    for (const id of new Set(mirror.items.map((m) => m.orderId))) {
      const o = orders.get(id);
      if (!o) continue; // an order whose only mirrored item was not shown
      o.items.sort(byCourse);
      o.readyItems.sort(byCourse);
    }
    const merged = [...orders.values()];
    if (mirror.items.length > 0) merged.sort((a, b) => a.openedAt.localeCompare(b.openedAt));

    return {
      orders: merged,
      unroutedCount,
      otherStationCount,
      pendingSyncCount: this.countPending(scope),
      lastSyncedAt: mirror.lastSyncedAt,
      // Nothing mirrored for this screen yet AND nothing local: "no orders" would be a guess.
      mirrorEmpty: mirror.lastSyncedAt === null && merged.length === 0,
    };
  }

  /**
   * Only the items the board holds for a refused tap (an item the cloud cancelled, see
   * MIRROR_HELD_FAILURE_HOURS): the extras a CLOUD board does not list. The route lays them over
   * the cloud's answer so they do not vanish while the cloud is up. There is no acknowledge call;
   * an item leaves when its hold runs out.
   */
  heldOrders(
    scope: Pick<KdsScope, 'tenantId' | 'locationId'>,
    options: { stationId?: string | string[] | null; mirrorKey?: string } = {}
  ): LocalBoardOrder[] {
    return this.board(scope, { ...options, heldOnly: true }).orders;
  }

  /**
   * The live items of the expo view (see kds-local-expo.ts), local rows first, then the cloud's
   * copy of orders this gateway holds no kitchen row for.
   *
   * - Local rows: queued/preparing always; ready only while the order is open (a paid order stays
   *   on the board by its items, rule 4, but a finished dish of a closed bill is not expedited).
   *   Voided and cancelled items are not rows. Nothing older than MIRROR_MAX_AGE_HOURS.
   * - Cloud copy: the freshest copy of each item over every screen's station key, minus items with
   *   a local row or voided here, minus off-board copies; a bump tapped here and not yet answered
   *   goes over it (forward only), as on the board.
   *
   * The last good GET /kds/expo answer (cloudExpo) decides which cloud orders are still live, and
   * the route shows its own line for each of them; board copies only supply the item rows of an
   * order with a tap of ours still unanswered, and of an order newer than that answer.
   *
   * shortcut: an order rebuilt from board copies lacks the stations whose ready items aged off the
   * cloud board (READY_WINDOW_SECONDS); with no expo answer yet (never fetched since the upgrade)
   * every board copy counts, as before. Upgrade: overlay a tap onto the answer's own line.
   */
  expoRows(scope: Pick<KdsScope, 'tenantId' | 'locationId'>): ExpoRow[] {
    const nowIso = this.now().toISOString();
    const oldest = new Date(Date.parse(nowIso) - MIRROR_MAX_AGE_HOURS * 3_600_000).toISOString();
    const readyAfter = new Date(
      Date.parse(nowIso) - EXPO_READY_WINDOW_SECONDS * 1000
    ).toISOString();
    const rows: ExpoRow[] = [];

    const local = this.db
      .prepare(
        `SELECT k.item_id, k.local_order_id, k.station_id, k.status, k.sent_at, k.ready_at,
                o.table_id, o.local_sequence
         FROM local_kds_items k
         JOIN local_order_items oi ON oi.id = k.item_id AND oi.local_order_id = k.local_order_id
         JOIN local_orders o ON o.id = k.local_order_id
              AND o.tenant_id = k.tenant_id AND o.location_id = k.location_id
         WHERE k.tenant_id = ? AND k.location_id = ?
           AND oi.status <> 'voided' AND k.sent_at >= ?
           AND (k.status IN ('queued', 'preparing')
                OR (k.status = 'ready' AND o.closed_at IS NULL AND o.stale_at IS NULL))
         ORDER BY k.sent_at ASC, k.item_id ASC`
      )
      .all(scope.tenantId, scope.locationId, oldest) as Array<{
      item_id: string;
      local_order_id: string;
      station_id: string | null;
      status: ExpoItemStatus;
      sent_at: string;
      ready_at: string | null;
      table_id: string | null;
      local_sequence: number;
    }>;
    // An order whose every item is finished waits on the pass only so long: one nobody collected for
    // the window is no longer something the pass is waiting on. An order with a dish still cooking
    // keeps its finished stations, however long ago they finished (the cell shows what is left).
    const waiting = new Map<string, boolean>();
    for (const r of local) {
      const stillOnPass = r.status !== 'ready' || r.ready_at === null || r.ready_at >= readyAfter;
      waiting.set(r.local_order_id, (waiting.get(r.local_order_id) ?? false) || stillOnPass);
    }
    const headers = new Map<string, Record<string, any> | null>();
    for (const r of local) {
      if (!waiting.get(r.local_order_id)) continue;
      if (!headers.has(r.local_order_id)) {
        headers.set(r.local_order_id, findMirrorOrder(this.db, scope, r.local_order_id));
      }
      const known = headers.get(r.local_order_id);
      rows.push({
        orderId: r.local_order_id,
        orderNumber: known?.orderNumber ?? `L-${r.local_sequence}`,
        orderStatus: known?.status ?? 'sent',
        tableId: known?.tableId ?? r.table_id,
        tableName: known?.tableName ?? null,
        areaName: known?.areaName ?? null,
        stationKey: r.station_id,
        status: r.status,
        sentAt: r.sent_at,
        readyAt: r.ready_at,
      });
    }

    const copies = this.db
      .prepare(
        `SELECT i.item_id, i.order_id, i.status, i.item_json, i.sent_at, i.ready_at, o.order_json,
                s.last_synced_at AS synced
         FROM kds_cloud_mirror_items i
         JOIN kds_cloud_mirror_state s
           ON s.tenant_id = i.tenant_id AND s.location_id = i.location_id
          AND s.station_key = i.station_key
         JOIN kds_cloud_mirror_orders o
           ON o.tenant_id = i.tenant_id AND o.location_id = i.location_id
          AND o.station_key = i.station_key AND o.order_id = i.order_id
         WHERE i.tenant_id = ? AND i.location_id = ? AND s.last_synced_at >= ?
           AND json_extract(i.item_json, '$.${OFF_BOARD_KEY}') IS NOT 1
           AND NOT EXISTS (SELECT 1 FROM local_kds_items k
                            WHERE k.tenant_id = i.tenant_id AND k.location_id = i.location_id
                              AND k.item_id = i.item_id)
           AND NOT EXISTS (SELECT 1 FROM local_order_items oi
                             JOIN local_orders lo ON lo.id = oi.local_order_id
                            WHERE oi.id = i.item_id AND oi.status = 'voided'
                              AND lo.tenant_id = i.tenant_id AND lo.location_id = i.location_id)
         ORDER BY s.last_synced_at DESC, i.item_id ASC`
      )
      .all(scope.tenantId, scope.locationId, oldest) as Array<{
      item_id: string;
      order_id: string;
      status: MirrorItemStatus;
      item_json: string;
      sent_at: string;
      ready_at: string | null;
      order_json: string;
      synced: string;
    }>;
    const overlays = this.mirrorOverlays(scope);
    // The last good expo answer says which orders were still in the kitchen when the cloud last
    // answered. A station board copy that was not refreshed since (a screen nobody watches) still
    // lists items the cloud has served or cancelled; those orders are not brought back from it. An
    // order the expo answer does not know is shown from a board copy only when that copy is NEWER
    // than the answer (it was sent after it), and an order the answer does know is taken from the
    // answer itself (expoCopyOrders) unless a tap of ours is still unanswered on one of its items.
    const live = this.cloudExpo(scope);
    const liveIds = live ? new Set(live.orders.map((o) => o.orderId)) : null;
    const seen = new Set<string>();
    const fresh: Array<{
      c: (typeof copies)[number];
      item: Record<string, any>;
      order: Record<string, any>;
    }> = [];
    for (const c of copies) {
      if (seen.has(c.item_id)) continue; // the freshest copy came first
      seen.add(c.item_id);
      try {
        fresh.push({ c, item: JSON.parse(c.item_json), order: JSON.parse(c.order_json) });
      } catch {
        // a copy we cannot read is skipped, never a reason to lose the rest
      }
    }
    const tapped = new Set<string>();
    for (const { c } of fresh) {
      const pending = overlays.get(c.item_id)?.pending;
      const copyStatus: ExpoItemStatus = c.status === 'sent' ? 'queued' : c.status;
      if (pending !== undefined && RANK[pending.status] > RANK[copyStatus]) tapped.add(c.order_id);
    }
    for (const { c, item, order } of fresh) {
      if (live && liveIds && !tapped.has(c.order_id)) {
        if (liveIds.has(c.order_id)) continue; // the answer's own line is used
        if (c.synced <= live.lastSyncedAt) continue; // gone from the kitchen since the answer
      }
      const copyStatus: ExpoItemStatus = c.status === 'sent' ? 'queued' : c.status;
      const pending = overlays.get(c.item_id)?.pending;
      const ahead = pending !== undefined && RANK[pending.status] > RANK[copyStatus];
      const status: ExpoItemStatus = ahead ? (pending.status as ExpoItemStatus) : copyStatus;
      rows.push({
        orderId: c.order_id,
        orderNumber: order.orderNumber ?? c.order_id.slice(0, 8),
        orderStatus: order.status ?? 'sent',
        tableId: order.tableId ?? null,
        tableName: order.tableName ?? null,
        areaName: order.areaName ?? null,
        stationKey: typeof item.kitchenStation === 'string' ? item.kitchenStation : null,
        status,
        sentAt: c.sent_at,
        readyAt: ahead ? (pending.readyAt ?? c.ready_at) : c.ready_at,
      });
    }
    return rows;
  }

  /** Records the cloud's board answer for this screen. False = not a board, nothing written. */
  mirrorCloudBoard(
    scope: Pick<KdsScope, 'tenantId' | 'locationId'>,
    stationKey: string,
    body: string
  ): boolean {
    return writeCloudBoard(this.db, scope, stationKey, body, this.now().toISOString());
  }

  /** Deletes this screen's copy (the cloud refused the terminal), including its sync time. */
  forgetCloudBoard(scope: Pick<KdsScope, 'tenantId' | 'locationId'>, stationKey: string): void {
    forgetCloudBoard(this.db, scope, stationKey);
  }

  /** Records the cloud's station list for this tenant and location. False = not a list, nothing written. */
  mirrorCloudStations(
    scope: Pick<KdsScope, 'tenantId' | 'locationId'>,
    includeInactive: boolean,
    body: string
  ): boolean {
    return writeCloudStations(this.db, scope, includeInactive, body, this.now().toISOString());
  }

  /** The last good station list the cloud gave, or null (never, or older than the cache allows). */
  cloudStations(
    scope: Pick<KdsScope, 'tenantId' | 'locationId'>,
    includeInactive: boolean
  ): { stations: CachedStation[]; lastSyncedAt: string } | null {
    return readCloudStations(this.db, scope, includeInactive, this.now().toISOString());
  }

  /** The cloud refused this terminal: its cached station lists go with it. */
  forgetCloudStations(scope: Pick<KdsScope, 'tenantId' | 'locationId'>): void {
    forgetCloudStations(this.db, scope);
  }

  /** Records the cloud's answer to GET /kds/expo. False = not an expo answer, nothing written. */
  mirrorCloudExpo(scope: Pick<KdsScope, 'tenantId' | 'locationId'>, body: string): boolean {
    return writeCloudExpo(this.db, scope, body, this.now().toISOString());
  }

  /** The last good expo answer the cloud gave, or null (never, or older than the mirror allows). */
  cloudExpo(
    scope: Pick<KdsScope, 'tenantId' | 'locationId'>
  ): { orders: CachedExpoOrder[]; lastSyncedAt: string } | null {
    return readCloudExpo(this.db, scope, this.now().toISOString());
  }

  /** The cloud refused this terminal: its expo copy goes with it. */
  forgetCloudExpo(scope: Pick<KdsScope, 'tenantId' | 'locationId'>): void {
    forgetCloudExpo(this.db, scope);
  }

  /**
   * When the gateway last had any answer of the cloud's kitchen view for this location (the expo
   * copy or any station's board copy), or null when it never did. What the screen shows as
   * "Nije uživo od".
   */
  cloudKnownSince(scope: Pick<KdsScope, 'tenantId' | 'locationId'>): string | null {
    const row = this.db
      .prepare(
        `SELECT MAX(t) AS at FROM (
           SELECT MAX(last_synced_at) AS t FROM kds_cloud_mirror_state
            WHERE tenant_id = ? AND location_id = ?
           UNION ALL
           SELECT MAX(last_synced_at) AS t FROM kds_cloud_mirror_expo
            WHERE tenant_id = ? AND location_id = ?)`
      )
      .get(scope.tenantId, scope.locationId, scope.tenantId, scope.locationId) as
      { at: string | null } | undefined;
    return row?.at ?? null;
  }

  /**
   * True while a kitchen tap on this item is still waiting for the cloud (queued or held). A recall
   * sent to the cloud then would overtake the `ready` still in the queue, so the cloud would see the
   * recall before the finish it undoes. Waiting for the link does help here.
   */
  hasUndeliveredBump(scope: Pick<KdsScope, 'tenantId' | 'locationId'>, itemId: string): boolean {
    return this.hasBumpWhere(scope, itemId, `sync_result IS NULL OR sync_result LIKE 'held:%'`);
  }

  /**
   * True when the cloud will never have this item's `ready` (it refused, or the outbox gave up).
   * Waiting for the link would never make a recall possible, so the screen must not promise it.
   */
  hasRefusedBump(scope: Pick<KdsScope, 'tenantId' | 'locationId'>, itemId: string): boolean {
    return this.hasBumpWhere(
      scope,
      itemId,
      `sync_result LIKE 'rejected:%' OR sync_result LIKE 'dead_lettered:%'`
    );
  }

  private hasBumpWhere(
    scope: Pick<KdsScope, 'tenantId' | 'locationId'>,
    itemId: string,
    condition: string
  ): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM kds_bump_log
         WHERE tenant_id = ? AND location_id = ? AND item_id = ? AND (${condition})
         LIMIT 1`
      )
      .get(scope.tenantId, scope.locationId, itemId);
    return row !== undefined;
  }

  /**
   * The cloud took a recall: the item is back in preparation there, so the gateway's own row follows
   * (the one place a local status moves backwards, and only because the cloud said so). Guarded on
   * `ready` so a row that moved on in the meantime is left alone. No row (a mirrored item) = nothing
   * to change; the next cloud board carries the new state.
   */
  applyRecallFromCloud(scope: Pick<KdsScope, 'tenantId' | 'locationId'>, itemId: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE local_kds_items
            SET status = 'preparing', ready_at = NULL, local_revision = local_revision + 1,
                pending_sync = 0, updated_at = ?
          WHERE tenant_id = ? AND location_id = ? AND item_id = ? AND status = 'ready'`
      )
      .run(this.now().toISOString(), scope.tenantId, scope.locationId, itemId);
    return res.changes > 0;
  }

  /** A held off-board copy (cancelled in the cloud, tap refused): never bumpable. */
  isOffBoardItem(scope: Pick<KdsScope, 'tenantId' | 'locationId'>, itemId: string): boolean {
    return isOffBoardItem(this.db, scope, itemId);
  }

  /** The item is a cloud-owned ticket this gateway mirrored but never sent: no local row to bump. */
  isMirroredItem(scope: Pick<KdsScope, 'tenantId' | 'locationId'>, itemId: string): boolean {
    return isMirroredItem(this.db, scope, itemId, this.now().toISOString());
  }
}

interface BoardRow {
  item_id: string;
  local_order_id: string;
  station_id: string | null;
  status: KdsItemStatus;
  local_revision: number;
  pending_sync: number;
  cancelled_by: 'local' | 'cloud' | null;
  last_sync_result: string | null;
  sent_at: string;
  ready_at: string | null;
  product_name: string;
  quantity: number;
  item_note: string | null;
  modifiers_json: string;
  order_type: string;
  guest_count: number | null;
  table_id: string | null;
  order_note: string | null;
  local_sequence: number;
}

export interface LocalBoardItem {
  id: string;
  productName: string;
  variantName: string | null;
  quantity: number;
  /** `cancelled` only together with `offBoard`: inactive, no bump button. */
  status: 'sent' | 'preparing' | 'ready' | 'cancelled';
  /**
   * Present (true) only on an item the cloud board no longer lists, kept because the kitchen's
   * latest tap on it was refused. Always with status `cancelled`, `syncFailed` true and a code from
   * HELD_REASONS in `syncFailedReason`. Never bumpable (409 KDS_ITEM_CANCELLED).
   */
  offBoard?: true;
  kitchenStation: string | null;
  /** True when the till sent the item without a station (kitchenStation is then null). */
  unrouted: boolean;
  note: string | null;
  seatNumber: number | null;
  course: number | null;
  displayOrder: number | null;
  sentAt: string | null;
  elapsedSeconds: number;
  slaState: 'ok' | 'warning' | 'critical';
  modifiers: Array<{ id: string; name: string; quantity: number; priceDeltaMinor: number }>;
  pendingSync: boolean;
  /** The cloud never accepted this item's latest bump (dead-lettered or rejected); see syncFailureReason. */
  syncFailed: boolean;
  syncFailedReason: string | null;
  revision: number;
  /**
   * Copied from the cloud's board (see kds-cloud-mirror.ts): a cloud-owned item with no local row.
   * A tap on it is queued (bumpMirrored) and shown with `pendingSync` until the cloud answers.
   */
  mirrored?: boolean;
}

export interface LocalBoardOrder {
  orderId: string;
  /** `L-<n>` for a local order, the cloud's integer (as the cloud board sends it) for a mirrored one. */
  orderNumber: string | number;
  orderNumberPending: boolean;
  localOnly: boolean;
  /** Copied from the cloud's board; absent on an order the gateway holds itself. */
  mirrored?: boolean;
  status: string;
  type: string;
  guestCount: number | null;
  tableId: string | null;
  tableName: string | null;
  areaName: string | null;
  note: string | null;
  openedAt: string;
  elapsedSeconds: number;
  slaState: 'ok' | 'warning' | 'critical';
  items: LocalBoardItem[];
  readyItems: Array<Omit<LocalBoardItem, 'status'> & { status: 'ready'; readyAt: string | null }>;
  cancelledItems: never[];
}

export interface LocalBoard {
  orders: LocalBoardOrder[];
  /** Items with no station: shown on every station's board (flagged `unrouted`), counted here. */
  unroutedCount: number;
  /** Items routed to a station other than the one asked for: hidden from this board, counted. */
  otherStationCount: number;
  pendingSyncCount: number;
  /** When the cloud's board of this screen was last copied here (ISO UTC); null = never. */
  lastSyncedAt: string | null;
  /** Never mirrored AND no local order: the board is empty because it never saw the cloud's. */
  mirrorEmpty: boolean;
}

function secondsBetween(iso: string, nowMs: number): number {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, Math.floor((nowMs - t) / 1000)) : 0;
}

function parseModifiers(json: string): LocalBoardItem['modifiers'] {
  try {
    const raw = JSON.parse(json) as Array<{
      modifierId?: string;
      name?: string;
      priceDeltaMinor?: number;
      quantity?: number;
    }>;
    return raw.map((m) => ({
      id: String(m.modifierId ?? ''),
      name: String(m.name ?? ''),
      quantity: Number(m.quantity ?? 1),
      priceDeltaMinor: Number(m.priceDeltaMinor ?? 0),
    }));
  } catch {
    return [];
  }
}
