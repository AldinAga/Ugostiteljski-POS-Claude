import type Database from 'better-sqlite3';

/** The event types of the KDS offline sync contract (#314). They form their own FIFO lane. */
export const KDS_SYNC_EVENT_TYPES: readonly string[] = [
  'kds.item.bumped.offline',
  'order.status_changed.offline',
];

/** last_error prefix of a row waiting out a licence hold (no schema column; see holdForLicence). */
export const HELD_PREFIX = 'Held: ';
/** last_error prefix of a dead-lettered row the operator must look at (unknown/blank cloud answer). */
export const QUARANTINE_PREFIX = 'Quarantine: ';

/**
 * Adds outbox.unknown_answer_count (unknown 200 answers of the cloud, counted apart from the
 * 4xx refusals in rejection_count). Created here, not in schema.sql: schema.sql only runs on a
 * SCHEMA_VERSION bump, and this change must not take a version number another branch holds.
 * Idempotent, so the worker calls it on every start and requeueFailedOutbox before it resets
 * the counter; old databases gain the column with 0.
 */
export function ensureUnknownAnswerColumn(db: Database.Database): void {
  const have = (db.prepare('PRAGMA table_info(outbox)').all() as Array<{ name: string }>).some(
    (c) => c.name === 'unknown_answer_count'
  );
  if (!have) {
    db.exec('ALTER TABLE outbox ADD COLUMN unknown_answer_count INTEGER NOT NULL DEFAULT 0');
  }
}

const KDS_IN = KDS_SYNC_EVENT_TYPES.map((t) => `'${t}'`).join(', ');

/** orderItemId of a row's payload; NULL for order-level events and for unreadable payloads. */
const itemKey = (alias: string) =>
  `(CASE WHEN json_valid(${alias}.payload) THEN json_extract(${alias}.payload, '$.orderItemId') END)`;

/**
 * SQL predicate: row `earlier` must be settled before row `o` of the same aggregate may be sent.
 * Shared by the worker (what to send) and outbox-status (what is a stuck head), so they agree.
 *
 * Everything outside the KDS lane keeps the plain per-aggregate FIFO and is never blocked by a
 * KDS row: under a real licence expiry a held kitchen bump must not park a payment of the same
 * order behind it (both use aggregate_type 'order' and the order id). Inside the KDS lane a
 * bump waits only for earlier bumps of the SAME item (and for order-level status changes, which
 * have no item and so order against every bump). A KDS row still waits for earlier non-KDS rows
 * of its order (the order and its items must reach the cloud before a bump of them).
 *
 * CONSEQUENCE, deliberate: an `order.item_voided.offline` row (non-KDS) can overtake an earlier
 * held bump of the same item. The cloud then receives the bump for an item it already knows as
 * voided and answers `rejected` / `item_cancelled` (the contract's permanent reason), so the
 * bump dead-letters with that reason and changes nothing. Making the void wait for the bump
 * instead would be worse: the void blocks every later non-KDS row of the order by plain FIFO,
 * so a payment would end up parked behind a bump held for a KDS licence the venue may never buy.
 */
export function earlierBlocksSql(o = 'o', earlier = 'earlier'): string {
  return `${earlier}.aggregate_type = ${o}.aggregate_type
    AND ${earlier}.aggregate_id = ${o}.aggregate_id
    AND ${earlier}.processed_at IS NULL
    AND ${earlier}.dead_lettered_at IS NULL
    AND ${earlier}.rowid < ${o}.rowid
    AND (
      (${o}.event_type NOT IN (${KDS_IN}) AND ${earlier}.event_type NOT IN (${KDS_IN}))
      OR (${o}.event_type IN (${KDS_IN}) AND (
            ${earlier}.event_type NOT IN (${KDS_IN})
            OR ${itemKey(o)} IS NULL OR ${itemKey(earlier)} IS NULL
            OR ${itemKey(o)} = ${itemKey(earlier)}))
    )`;
}
