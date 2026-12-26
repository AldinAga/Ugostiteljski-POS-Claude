/**
 * A copy of the CLOUD kitchen board, kept in the gateway's SQLite while the cloud answers, so the
 * local board still has the orders the cloud had (QR guest orders, a till that works through the
 * cloud) when the connection drops. Without it the local board only knows what this gateway sent.
 *
 * THE RULES THAT MATTER
 * ---------------------
 * 1. Never the local rows. The mirror lives in its own tables (schema v30) and this file never
 *    writes to local_kds_items, kds_bump_log or the outbox. A local bump therefore cannot be
 *    overwritten by a cloud answer. A tap on a mirrored item is queued by
 *    LocalKdsService.bumpMirrored (kds_bump_log + outbox) and laid over the copy at read time, so
 *    the replacement below cannot erase it; the one write INTO the copy is kds-sync-hooks moving an
 *    item forward once the cloud has answered its bump.
 * 2. Tenant AND location on every statement. The station key is part of the primary key because the
 *    cloud's board is per station: the mirror of one screen is what that screen's board showed.
 * 3. A good answer replaces the key's copy as a whole: an order or item that left the cloud board
 *    leaves the mirror, EXCEPT an item whose latest kitchen tap is unanswered or was refused (the
 *    cloud cancelled it while the gateway was offline): it stays, marked off-board in item_json, for
 *    MIRROR_HELD_FAILURE_HOURS after the tap, so the kitchen sees the tap did not take. Only a 200 with a readable `orders` array is written; anything else leaves
 *    the previous copy and its `last_synced_at` alone (an old time is the honest "not live since").
 * 4. Bounded. Finished items past MIRROR_FINISHED_RETENTION and whole copies not refreshed for
 *    MIRROR_MAX_AGE are deleted on every write, a bounded batch at a time; reading hides them even
 *    before they are deleted. An item's own age is NOT a bound: the cloud board has no age cut, so
 *    a ticket still open there (sent yesterday, never bumped) is on the mirror too. Cutting by
 *    sent_at emptied the copy of a board that was full (state written, zero rows).
 * 5. Allow-listed fields only. What the board shows (names, quantities, notes, modifiers, table) is
 *    stored; anything else the cloud's answer carries is dropped.
 */

import type Database from 'better-sqlite3';

/** A copy not refreshed for this long is stale and is dropped (written and read). */
export const MIRROR_MAX_AGE_HOURS = 12;
/** A finished (ready) item stays in the table this long, then it is deleted on the next write. */
export const MIRROR_FINISHED_RETENTION_MINUTES = 15;
/**
 * An item the cloud board no longer lists stays in the copy while the LATEST bump the kitchen
 * tapped on it is unanswered or was refused (an item cancelled in the cloud while the gateway was
 * offline), for this long after the tap. There is no acknowledge call: the bound is the way out.
 */
export const MIRROR_HELD_FAILURE_HOURS = MIRROR_MAX_AGE_HOURS;
/** Marks such a kept row inside item_json (no schema change): it is not on the cloud board. */
export const OFF_BOARD_KEY = 'offBoard';
/** Caps on one board answer, so a hostile or broken answer cannot grow the table without bound. */
export const MIRROR_MAX_ORDERS_PER_BOARD = 300;
export const MIRROR_MAX_ITEMS_PER_BOARD = 2000;
/** Rows deleted per statement per write: pruning is bounded work, the rest waits for the next write. */
const PRUNE_BATCH = 500;

export interface MirrorScope {
  tenantId: string;
  locationId: string;
}

export type MirrorItemStatus = 'sent' | 'preparing' | 'ready';

const STATUS: Record<string, MirrorItemStatus> = {
  sent: 'sent',
  queued: 'sent',
  preparing: 'preparing',
  ready: 'ready',
};

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** A valid timestamp as ISO UTC, else the fallback. Strings compare right only in one format. */
function iso(v: unknown, fallback: string | null): string | null {
  if (typeof v !== 'string') return fallback;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : fallback;
}

function modifiers(v: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(v)) return [];
  return v
    .slice(0, 50)
    .map((m: { id?: unknown; name?: unknown; quantity?: unknown; priceDeltaMinor?: unknown }) => ({
      id: String(m?.id ?? ''),
      name: String(m?.name ?? ''),
      quantity: Number(m?.quantity ?? 1),
      priceDeltaMinor: Number(m?.priceDeltaMinor ?? 0),
    }));
}

/**
 * SQL condition (one `?` = the oldest tap that still counts) on a mirror item row aliased `a`: no
 * local row, and its latest logged bump is unanswered, held, refused, dead-lettered or ignored.
 * The unanswered case matters too: a board can replace the copy before the refusal arrives.
 */
const heldBumpSql = (a: string) => `
  NOT EXISTS (SELECT 1 FROM local_kds_items lk
               WHERE lk.tenant_id = ${a}.tenant_id AND lk.item_id = ${a}.item_id)
  AND EXISTS (SELECT 1 FROM kds_bump_log b
               WHERE b.tenant_id = ${a}.tenant_id AND b.location_id = ${a}.location_id
                 AND b.item_id = ${a}.item_id AND b.occurred_at >= ?
                 AND b.new_revision = (SELECT MAX(x.new_revision) FROM kds_bump_log x
                                        WHERE x.tenant_id = b.tenant_id AND x.item_id = b.item_id)
                 AND (b.sync_result IS NULL OR b.sync_result LIKE 'held:%'
                      OR b.sync_result LIKE 'rejected:%' OR b.sync_result LIKE 'dead_lettered:%'
                      OR b.sync_result LIKE 'delivered:transition_not_allowed%'))`;

const heldSince = (nowIso: string): string =>
  new Date(Date.parse(nowIso) - MIRROR_HELD_FAILURE_HOURS * 3_600_000).toISOString();

interface OrderRow {
  id: string;
  json: string;
}
interface ItemRow {
  id: string;
  orderId: string;
  status: MirrorItemStatus;
  json: string;
  sentAt: string;
  readyAt: string | null;
}

/**
 * Stores the cloud's board answer for one tenant, location and station key. Returns false (and
 * writes nothing) when the body is not a board; true when the copy was replaced. The caller treats
 * a throw as "the mirror is unavailable", never as a reason to fail the board request.
 */
export function writeCloudBoard(
  db: Database.Database,
  scope: MirrorScope,
  stationKey: string,
  body: string,
  nowIso: string
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  const orders = (parsed as { orders?: unknown } | null)?.orders;
  if (!Array.isArray(orders)) return false;

  const orderRows: OrderRow[] = [];
  const itemRows: ItemRow[] = [];
  for (const o of orders.slice(0, MIRROR_MAX_ORDERS_PER_BOARD) as Array<Record<string, any>>) {
    const orderId = str(o?.orderId);
    if (!orderId) continue;
    const openedAt = iso(o.openedAt, nowIso)!;
    orderRows.push({
      id: orderId,
      json: JSON.stringify({
        // The cloud's order_number is an integer and goes out as a JSON number; kept as sent so the
        // screen gets the same type from the mirror as from the cloud board.
        orderNumber: int(o.orderNumber) ?? str(o.orderNumber),
        status: str(o.status) ?? 'sent',
        type: str(o.type) ?? 'dine_in',
        guestCount: int(o.guestCount),
        tableId: str(o.tableId),
        tableName: str(o.tableName),
        areaName: str(o.areaName),
        note: str(o.note),
        openedAt,
      }),
    });
    const listed = [
      ...(Array.isArray(o.items) ? o.items : []),
      ...(Array.isArray(o.readyItems) ? o.readyItems : []),
    ] as Array<Record<string, any>>;
    for (const it of listed) {
      const id = str(it?.id);
      const status = STATUS[String(it?.status)];
      if (!id || !status || itemRows.length >= MIRROR_MAX_ITEMS_PER_BOARD) continue;
      itemRows.push({
        id,
        orderId,
        status,
        sentAt: iso(it.sentAt, openedAt)!,
        readyAt: status === 'ready' ? iso(it.readyAt, null) : null,
        json: JSON.stringify({
          productName: str(it.productName) ?? '',
          variantName: str(it.variantName),
          quantity: int(it.quantity) ?? 1,
          kitchenStation: str(it.kitchenStation),
          note: str(it.note),
          seatNumber: int(it.seatNumber),
          course: int(it.course),
          displayOrder: int(it.displayOrder),
          modifiers: modifiers(it.modifiers),
        }),
      });
    }
  }

  const { tenantId, locationId } = scope;
  db.transaction(() => {
    const haveOrders = new Map(
      (
        db
          .prepare(
            `SELECT order_id, order_json FROM kds_cloud_mirror_orders
             WHERE tenant_id = ? AND location_id = ? AND station_key = ?`
          )
          .all(tenantId, locationId, stationKey) as Array<{ order_id: string; order_json: string }>
      ).map((r) => [r.order_id, r.order_json])
    );
    const upsertOrder = db.prepare(
      `INSERT INTO kds_cloud_mirror_orders (tenant_id, location_id, station_key, order_id, order_json)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, location_id, station_key, order_id)
       DO UPDATE SET order_json = excluded.order_json`
    );
    for (const o of orderRows) {
      if (haveOrders.get(o.id) !== o.json)
        upsertOrder.run(tenantId, locationId, stationKey, o.id, o.json);
    }
    const keepOrders = new Set(orderRows.map((o) => o.id));

    const haveItems = new Map(
      (
        db
          .prepare(
            `SELECT item_id, order_id, status, item_json, sent_at, ready_at FROM kds_cloud_mirror_items
             WHERE tenant_id = ? AND location_id = ? AND station_key = ?`
          )
          .all(tenantId, locationId, stationKey) as Array<{
          item_id: string;
          order_id: string;
          status: MirrorItemStatus;
          item_json: string;
          sent_at: string;
          ready_at: string | null;
        }>
      ).map((r) => [r.item_id, r])
    );
    const upsertItem = db.prepare(
      `INSERT INTO kds_cloud_mirror_items
         (tenant_id, location_id, station_key, item_id, order_id, status, item_json, sent_at, ready_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, location_id, station_key, item_id)
       DO UPDATE SET order_id = excluded.order_id, status = excluded.status,
                     item_json = excluded.item_json, sent_at = excluded.sent_at,
                     ready_at = excluded.ready_at`
    );
    for (const it of itemRows) {
      const old = haveItems.get(it.id);
      // The cloud may not say when an item became ready: the first answer that shows it ready is
      // the best time there is, and it must not move forward again on the next answer.
      const readyAt =
        it.status !== 'ready'
          ? null
          : (it.readyAt ?? (old?.status === 'ready' ? old.ready_at : null) ?? nowIso);
      if (
        old &&
        old.order_id === it.orderId &&
        old.status === it.status &&
        old.item_json === it.json &&
        old.sent_at === it.sentAt &&
        old.ready_at === readyAt
      ) {
        continue; // unchanged: a poll every few seconds must not rewrite the whole board
      }
      upsertItem.run(
        tenantId,
        locationId,
        stationKey,
        it.id,
        it.orderId,
        it.status,
        it.json,
        it.sentAt,
        readyAt
      );
    }
    const keepItems = new Set(itemRows.map((i) => i.id));
    // Items this answer no longer lists but whose latest tap is still open or was refused (the
    // cloud cancelled them while the gateway was offline): kept, marked off-board, with their
    // order (its row is already stored). The kitchen must see that its tap did not take.
    const held = db
      .prepare(
        `SELECT i.item_id FROM kds_cloud_mirror_items i
         WHERE i.tenant_id = ? AND i.location_id = ? AND i.station_key = ? AND ${heldBumpSql('i')}`
      )
      .all(tenantId, locationId, stationKey, heldSince(nowIso)) as Array<{ item_id: string }>;
    for (const { item_id } of held) {
      const old = haveItems.get(item_id);
      if (!old || keepItems.has(item_id)) continue;
      keepItems.add(item_id);
      keepOrders.add(old.order_id);
      const json = JSON.parse(old.item_json) as Record<string, unknown>;
      if (json[OFF_BOARD_KEY] !== true) {
        db.prepare(
          `UPDATE kds_cloud_mirror_items SET item_json = ?
           WHERE tenant_id = ? AND location_id = ? AND station_key = ? AND item_id = ?`
        ).run(
          JSON.stringify({ ...json, [OFF_BOARD_KEY]: true }),
          tenantId,
          locationId,
          stationKey,
          item_id
        );
      }
    }
    const dropItem = db.prepare(
      `DELETE FROM kds_cloud_mirror_items
       WHERE tenant_id = ? AND location_id = ? AND station_key = ? AND item_id = ?`
    );
    for (const id of haveItems.keys()) {
      if (!keepItems.has(id)) dropItem.run(tenantId, locationId, stationKey, id);
    }
    const dropOrder = db.prepare(
      `DELETE FROM kds_cloud_mirror_orders
       WHERE tenant_id = ? AND location_id = ? AND station_key = ? AND order_id = ?`
    );
    for (const id of haveOrders.keys()) {
      if (!keepOrders.has(id)) dropOrder.run(tenantId, locationId, stationKey, id);
    }

    db.prepare(
      `INSERT INTO kds_cloud_mirror_state (tenant_id, location_id, station_key, last_synced_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (tenant_id, location_id, station_key)
       DO UPDATE SET last_synced_at = excluded.last_synced_at`
    ).run(tenantId, locationId, stationKey, nowIso);

    pruneMirror(db, scope, nowIso);
  }).immediate();
  return true;
}

/** Drops one key's copy and its sync time: after this the key reads as never mirrored. */
export function forgetCloudBoard(
  db: Database.Database,
  scope: MirrorScope,
  stationKey: string
): void {
  const args = [scope.tenantId, scope.locationId, stationKey];
  db.transaction(() => {
    for (const table of [
      'kds_cloud_mirror_items',
      'kds_cloud_mirror_orders',
      'kds_cloud_mirror_state',
    ]) {
      db.prepare(
        `DELETE FROM ${table} WHERE tenant_id = ? AND location_id = ? AND station_key = ?`
      ).run(...args);
    }
  })();
}

/** A cached station list not refreshed for this long is not served (same bound as the board copy). */
export const STATIONS_MAX_AGE_HOURS = MIRROR_MAX_AGE_HOURS;
/** Cap on one station answer, so a broken answer cannot grow the table without bound. */
export const MAX_STATIONS = 200;

/** A station as kds-web reads it (KDSStation); anything else the cloud sent is dropped. */
export interface CachedStation {
  id: string;
  tenantId: string;
  locationId: string;
  code: string;
  name: string;
  displayOrder: number;
  settings: Record<string, unknown>;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

function stationOf(v: unknown): CachedStation | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const s = v as Record<string, unknown>;
  const id = str(s.id);
  const code = str(s.code);
  if (!id || !code) return null;
  const settings =
    s.settings && typeof s.settings === 'object' && !Array.isArray(s.settings)
      ? (s.settings as Record<string, unknown>)
      : {};
  return {
    id,
    tenantId: str(s.tenantId) ?? '',
    locationId: str(s.locationId) ?? '',
    code,
    name: str(s.name) ?? code,
    displayOrder: int(s.displayOrder) ?? 0,
    settings,
    isActive: s.isActive !== false,
    createdAt: str(s.createdAt) ?? '',
    updatedAt: str(s.updatedAt) ?? '',
  };
}

/**
 * Stores the cloud's answer to GET /kds/stations for one tenant, location and includeInactive flag.
 * Returns false (and writes nothing) when the body is not an array of stations; the previous copy
 * and its time stay, because an old time is the honest "not live since". A throw means "the cache
 * is unavailable" and never fails the request the screen is waiting for.
 */
export function writeCloudStations(
  db: Database.Database,
  scope: MirrorScope,
  includeInactive: boolean,
  body: string,
  nowIso: string
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed) || parsed.length > MAX_STATIONS) return false;
  const stations: CachedStation[] = [];
  for (const raw of parsed) {
    const station = stationOf(raw);
    if (!station) return false;
    stations.push(station);
  }
  db.prepare(
    `INSERT INTO kds_cloud_mirror_stations
       (tenant_id, location_id, include_inactive, stations_json, last_synced_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (tenant_id, location_id, include_inactive)
     DO UPDATE SET stations_json = excluded.stations_json, last_synced_at = excluded.last_synced_at`
  ).run(
    scope.tenantId,
    scope.locationId,
    includeInactive ? '1' : '0',
    JSON.stringify(stations),
    nowIso
  );
  return true;
}

/** The cached station list, or null when there is none or it is older than STATIONS_MAX_AGE_HOURS. */
export function readCloudStations(
  db: Database.Database,
  scope: MirrorScope,
  includeInactive: boolean,
  nowIso: string
): { stations: CachedStation[]; lastSyncedAt: string } | null {
  const row = db
    .prepare(
      `SELECT stations_json, last_synced_at FROM kds_cloud_mirror_stations
       WHERE tenant_id = ? AND location_id = ? AND include_inactive = ?`
    )
    .get(scope.tenantId, scope.locationId, includeInactive ? '1' : '0') as
    { stations_json: string; last_synced_at: string } | undefined;
  if (!row) return null;
  const oldest = new Date(Date.parse(nowIso) - STATIONS_MAX_AGE_HOURS * 3_600_000).toISOString();
  if (row.last_synced_at < oldest) return null;
  try {
    return {
      stations: JSON.parse(row.stations_json) as CachedStation[],
      lastSyncedAt: row.last_synced_at,
    };
  } catch {
    return null;
  }
}

/** The cloud refused this terminal: its station lists must not outlive that. */
export function forgetCloudStations(db: Database.Database, scope: MirrorScope): void {
  db.prepare(`DELETE FROM kds_cloud_mirror_stations WHERE tenant_id = ? AND location_id = ?`).run(
    scope.tenantId,
    scope.locationId
  );
}

/** Cap on the orders of one expo answer kept as the last good copy. */
export const MAX_EXPO_ORDERS = 500;

/** One expo order as the cloud answered it (kept as is: this view is shown, not interpreted). */
export type CachedExpoOrder = Record<string, unknown> & { orderId: string };

/**
 * Stores the cloud's last good answer to GET /kds/expo for this tenant and location. False (and
 * nothing written) when the body is not an expo answer: the previous copy and its time stay, an
 * old time being the honest "not live since". The copy tells the local expo view which orders
 * were still in the kitchen when the cloud last answered, so a stale board copy cannot bring back
 * an order the cloud had already finished or cancelled.
 */
export function writeCloudExpo(
  db: Database.Database,
  scope: MirrorScope,
  body: string,
  nowIso: string
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  const orders = (parsed as { orders?: unknown } | null)?.orders;
  if (!Array.isArray(orders) || orders.length > MAX_EXPO_ORDERS) return false;
  for (const o of orders) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
    if (typeof (o as { orderId?: unknown }).orderId !== 'string') return false;
    if (!Array.isArray((o as { stations?: unknown }).stations)) return false;
  }
  db.prepare(
    `INSERT INTO kds_cloud_mirror_expo (tenant_id, location_id, orders_json, last_synced_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (tenant_id, location_id)
     DO UPDATE SET orders_json = excluded.orders_json, last_synced_at = excluded.last_synced_at`
  ).run(scope.tenantId, scope.locationId, JSON.stringify(orders), nowIso);
  return true;
}

/** The last good expo answer, or null when there is none or it is older than the mirror's bound. */
export function readCloudExpo(
  db: Database.Database,
  scope: MirrorScope,
  nowIso: string
): { orders: CachedExpoOrder[]; lastSyncedAt: string } | null {
  const row = db
    .prepare(
      `SELECT orders_json, last_synced_at FROM kds_cloud_mirror_expo
       WHERE tenant_id = ? AND location_id = ?`
    )
    .get(scope.tenantId, scope.locationId) as
    { orders_json: string; last_synced_at: string } | undefined;
  if (!row) return null;
  const oldest = new Date(Date.parse(nowIso) - MIRROR_MAX_AGE_HOURS * 3_600_000).toISOString();
  if (row.last_synced_at < oldest) return null;
  try {
    return {
      orders: JSON.parse(row.orders_json) as CachedExpoOrder[],
      lastSyncedAt: row.last_synced_at,
    };
  } catch {
    return null;
  }
}

/** The cloud refused this terminal: its expo copy must not outlive that. */
export function forgetCloudExpo(db: Database.Database, scope: MirrorScope): void {
  db.prepare(`DELETE FROM kds_cloud_mirror_expo WHERE tenant_id = ? AND location_id = ?`).run(
    scope.tenantId,
    scope.locationId
  );
}

/** Bounded cleanup, run inside every write. Exported for the tests that prove each bound. */
export function pruneMirror(db: Database.Database, scope: MirrorScope, nowIso: string): void {
  const nowMs = Date.parse(nowIso);
  const oldest = new Date(nowMs - MIRROR_MAX_AGE_HOURS * 3_600_000).toISOString();
  const finished = new Date(nowMs - MIRROR_FINISHED_RETENTION_MINUTES * 60_000).toISOString();
  const { tenantId, locationId } = scope;
  // A whole copy that was not refreshed for MIRROR_MAX_AGE: every row of that key goes.
  const staleKey = `station_key IN (SELECT station_key FROM kds_cloud_mirror_state
                                    WHERE tenant_id = ? AND location_id = ? AND last_synced_at < ?)`;
  db.prepare(
    `DELETE FROM kds_cloud_mirror_items WHERE rowid IN (
       SELECT rowid FROM kds_cloud_mirror_items
       WHERE tenant_id = ? AND location_id = ?
         AND ((status = 'ready' AND ready_at < ?) OR ${staleKey})
       LIMIT ${PRUNE_BATCH})`
  ).run(tenantId, locationId, finished, tenantId, locationId, oldest);
  db.prepare(
    `DELETE FROM kds_cloud_mirror_orders WHERE rowid IN (
       SELECT o.rowid FROM kds_cloud_mirror_orders o
       WHERE o.tenant_id = ? AND o.location_id = ?
         AND (NOT EXISTS (SELECT 1 FROM kds_cloud_mirror_items i
                           WHERE i.tenant_id = o.tenant_id AND i.location_id = o.location_id
                             AND i.station_key = o.station_key AND i.order_id = o.order_id)
              OR o.${staleKey})
       LIMIT ${PRUNE_BATCH})`
  ).run(tenantId, locationId, tenantId, locationId, oldest);
}

export interface MirrorItem {
  itemId: string;
  orderId: string;
  status: MirrorItemStatus;
  sentAt: string;
  readyAt: string | null;
  item: Record<string, any>;
  order: Record<string, any>;
}

export interface MirrorRead {
  /** ISO UTC of the last good cloud board answer for this key; null = never mirrored. */
  lastSyncedAt: string | null;
  items: MirrorItem[];
}

/**
 * What the cloud board of this screen showed at its last good answer, minus anything already past
 * its window. Items that exist as a LOCAL row are left out: the gateway's own state wins, whatever
 * the cloud said. A copy older than MIRROR_MAX_AGE is not shown.
 */
export function readMirror(
  db: Database.Database,
  scope: MirrorScope,
  stationKey: string,
  window: { nowIso: string; readyAfterIso: string }
): MirrorRead {
  const { tenantId, locationId } = scope;
  const state = db
    .prepare(
      `SELECT last_synced_at FROM kds_cloud_mirror_state
       WHERE tenant_id = ? AND location_id = ? AND station_key = ?`
    )
    .get(tenantId, locationId, stationKey) as { last_synced_at: string } | undefined;
  if (!state) return { lastSyncedAt: null, items: [] };
  const oldest = new Date(
    Date.parse(window.nowIso) - MIRROR_MAX_AGE_HOURS * 3_600_000
  ).toISOString();
  if (state.last_synced_at < oldest) return { lastSyncedAt: state.last_synced_at, items: [] };

  const rows = db
    .prepare(
      `SELECT i.item_id, i.order_id, i.status, i.item_json, i.sent_at, i.ready_at, o.order_json
       FROM kds_cloud_mirror_items i
       JOIN kds_cloud_mirror_orders o
         ON o.tenant_id = i.tenant_id AND o.location_id = i.location_id
        AND o.station_key = i.station_key AND o.order_id = i.order_id
       WHERE i.tenant_id = ? AND i.location_id = ? AND i.station_key = ?
         AND (i.status <> 'ready' OR i.ready_at >= ?)
         AND (json_extract(i.item_json, '$.${OFF_BOARD_KEY}') IS NOT 1
              OR EXISTS (SELECT 1 FROM kds_bump_log b
                          WHERE b.tenant_id = i.tenant_id AND b.location_id = i.location_id
                            AND b.item_id = i.item_id AND b.occurred_at >= ?))
         AND NOT EXISTS (SELECT 1 FROM local_kds_items k
                          WHERE k.tenant_id = i.tenant_id AND k.location_id = i.location_id
                            AND k.item_id = i.item_id)
         AND NOT EXISTS (SELECT 1 FROM local_order_items oi
                           JOIN local_orders lo ON lo.id = oi.local_order_id
                          WHERE oi.id = i.item_id AND oi.status = 'voided'
                            AND lo.tenant_id = i.tenant_id AND lo.location_id = i.location_id)
       ORDER BY i.sent_at ASC, i.item_id ASC`
    )
    // A refused/cancelled copy is held only 12 h after the tap (#442); checked on read too, because
    // with the cloud down no board write ever re-applies the limit.
    .all(
      tenantId,
      locationId,
      stationKey,
      window.readyAfterIso,
      heldSince(window.nowIso)
    ) as Array<{
    item_id: string;
    order_id: string;
    status: MirrorItemStatus;
    item_json: string;
    sent_at: string;
    ready_at: string | null;
    order_json: string;
  }>;
  const items: MirrorItem[] = [];
  for (const r of rows) {
    try {
      items.push({
        itemId: r.item_id,
        orderId: r.order_id,
        status: r.status,
        sentAt: r.sent_at,
        readyAt: r.ready_at,
        item: JSON.parse(r.item_json),
        order: JSON.parse(r.order_json),
      });
    } catch {
      // A row we cannot read is skipped, never a reason to lose the rest of the board.
    }
  }
  return { lastSyncedAt: state.last_synced_at, items };
}

/**
 * What the cloud board last showed of one item, from any station's copy (the freshest sent_at wins):
 * its kitchen station, status and times. Null = no screen has ever shown it to this gateway. Used when
 * the till voids an item the gateway holds no kitchen row for (a cloud or QR order taken over).
 */
export function findMirrorItem(
  db: Database.Database,
  scope: MirrorScope,
  itemId: string
): {
  station: string | null;
  status: MirrorItemStatus;
  sentAt: string;
  readyAt: string | null;
} | null {
  const row = db
    .prepare(
      `SELECT status, sent_at, ready_at, json_extract(item_json, '$.kitchenStation') AS station
       FROM kds_cloud_mirror_items
       WHERE tenant_id = ? AND location_id = ? AND item_id = ?
       ORDER BY sent_at DESC LIMIT 1`
    )
    .get(scope.tenantId, scope.locationId, itemId) as
    | { status: MirrorItemStatus; sent_at: string; ready_at: string | null; station: string | null }
    | undefined;
  return row
    ? {
        station: typeof row.station === 'string' && row.station ? row.station : null,
        status: row.status,
        sentAt: row.sent_at,
        readyAt: row.ready_at,
      }
    : null;
}

/** The order card header the cloud board last showed (number, table, type ...), or null. */
export function findMirrorOrder(
  db: Database.Database,
  scope: MirrorScope,
  orderId: string
): Record<string, any> | null {
  const row = db
    .prepare(
      `SELECT order_json FROM kds_cloud_mirror_orders
       WHERE tenant_id = ? AND location_id = ? AND order_id = ? LIMIT 1`
    )
    .get(scope.tenantId, scope.locationId, orderId) as { order_json: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.order_json);
  } catch {
    return null;
  }
}

/** True when the mirror holds the item only as an off-board (cancelled, refused) copy. */
export function isOffBoardItem(db: Database.Database, scope: MirrorScope, itemId: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM kds_cloud_mirror_items i
         WHERE i.tenant_id = ? AND i.location_id = ? AND i.item_id = ?
           AND json_extract(i.item_json, '$.${OFF_BOARD_KEY}') = 1
           AND NOT EXISTS (SELECT 1 FROM local_kds_items k
                            WHERE k.tenant_id = i.tenant_id AND k.location_id = i.location_id
                              AND k.item_id = i.item_id)
         LIMIT 1`
      )
      .get(scope.tenantId, scope.locationId, itemId) !== undefined
  );
}

/**
 * True when this tenant and location have a mirrored copy of the item that is NOT a local row, and
 * it is still within the age limit: the cloud owns it, the gateway cannot bump it on its own.
 */
export function isMirroredItem(
  db: Database.Database,
  scope: MirrorScope,
  itemId: string,
  nowIso: string
): boolean {
  const oldest = new Date(Date.parse(nowIso) - MIRROR_MAX_AGE_HOURS * 3_600_000).toISOString();
  return (
    db
      .prepare(
        `SELECT 1 FROM kds_cloud_mirror_items i
         JOIN kds_cloud_mirror_state s
           ON s.tenant_id = i.tenant_id AND s.location_id = i.location_id
          AND s.station_key = i.station_key
         WHERE i.tenant_id = ? AND i.location_id = ? AND i.item_id = ? AND s.last_synced_at >= ?
           AND NOT EXISTS (SELECT 1 FROM local_kds_items k
                            WHERE k.tenant_id = i.tenant_id AND k.location_id = i.location_id
                              AND k.item_id = i.item_id)
           AND COALESCE(json_extract(i.item_json, '$.${OFF_BOARD_KEY}'), 0) = 0
         LIMIT 1`
      )
      .get(scope.tenantId, scope.locationId, itemId, oldest) !== undefined
  );
}
