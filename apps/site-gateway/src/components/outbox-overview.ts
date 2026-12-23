import type Database from 'better-sqlite3';
import { parseSqliteUtcMs } from './outbox-status.js';
import {
  HELD_PREFIX,
  KDS_SYNC_EVENT_TYPES,
  QUARANTINE_PREFIX,
  earlierBlocksSql,
} from './outbox-lanes.js';

const PAYMENT_EVENT = 'order.payment_recorded.offline';
const KDS_IN = KDS_SYNC_EVENT_TYPES.map((t) => `'${t}'`).join(', ');

/**
 * Read-only "what is stuck in the outbox, and why" for the operator (GET /api/outbox/overview).
 *
 * Nothing here reads or returns `payload`: the five queries touch metadata columns only, count
 * undelivered rows through idx_outbox_processed (`processed_at IS NULL`) and bound every
 * result set with a LIMIT. The only payload access is the KDS lane predicate inside
 * earlierBlocksSql (json_extract of orderItemId), shared with the worker, and only for KDS rows.
 *
 * States are mutually exclusive and cover the undelivered rows (processed_at IS NULL):
 *   dead_lettered  dead_lettered_at set (a dead-lettered row is NOT a blocker, see below)
 *   held           waiting out a licence hold (last_error starts with `Held: `)
 *   retrying       failed at least once (retry_count > 0), not held
 *   pending        never failed (retry_count = 0), not held
 * `/api/outbox/status` counts differently (its `pending` is every undelivered row, its
 * `retrying` starts at 5 failures); this overview is the exclusive split.
 *
 * FIFO: a dead-lettered row does not block the later events of its aggregate (earlierBlocksSql
 * ignores dead-lettered rows), they overtake it. What blocks is a FAILING head (retrying), counted
 * in `blockedAggregates`. `deadLetteredAggregatesWithLaterEvents` is the other half: aggregates
 * where something after the dead-lettered row was already sent or is queued, i.e. the cloud
 * saw the order's events out of order.
 */

export const OVERVIEW_MAX_REASON_GROUPS = 200;
export const OVERVIEW_MAX_EVENT_TYPES = 50;
export const OVERVIEW_MAX_AGGREGATES = 10_000;
export const OVERVIEW_PROCESSED_CAP = 100_000;
export const EXAMPLE_MAX_CHARS = 200;

type OverviewState = 'pending' | 'held' | 'retrying' | 'dead_lettered';

const STATE_SQL = `CASE
  WHEN dead_lettered_at IS NOT NULL THEN 'dead_lettered'
  WHEN last_error LIKE '${HELD_PREFIX}%' THEN 'held'
  WHEN retry_count > 0 THEN 'retrying'
  ELSE 'pending' END`;

/** The SQL of the overview, exported so a test can EXPLAIN QUERY PLAN exactly what runs. */
export const OVERVIEW_SQL = {
  states: `SELECT ${STATE_SQL} AS state, event_type AS eventType, COUNT(*) AS n,
                  MIN(created_at) AS oldestCreatedAt, MIN(dead_lettered_at) AS oldestDeadLetteredAt
             FROM outbox
            WHERE processed_at IS NULL
            GROUP BY state, event_type
            LIMIT 1000`,
  // Bare columns (event_type, aggregate_type, text) come from the row holding MIN(rowid): the
  // oldest row of the group, so the example is one real, coherent row.
  reasons: `SELECT ${STATE_SQL} AS state, SUBSTR(last_error, 1, 80) AS head, COUNT(*) AS n,
                   MIN(rowid) AS firstRow, event_type AS eventType,
                   aggregate_type AS aggregateType, SUBSTR(last_error, 1, 400) AS text
              FROM outbox
             WHERE processed_at IS NULL AND (last_error IS NOT NULL OR dead_lettered_at IS NOT NULL)
             GROUP BY state, head
             ORDER BY n DESC
             LIMIT ${OVERVIEW_MAX_REASON_GROUPS}`,
  processed: `SELECT COUNT(*) AS n FROM (
                SELECT 1 FROM outbox WHERE processed_at >= ? LIMIT ${OVERVIEW_PROCESSED_CAP})`,
  blocked: `SELECT COUNT(*) AS n FROM (
              SELECT DISTINCT o.aggregate_type, o.aggregate_id
                FROM outbox o
               WHERE o.processed_at IS NULL AND o.dead_lettered_at IS NULL AND o.retry_count > 0
                 AND (o.last_error IS NULL OR o.last_error NOT LIKE '${HELD_PREFIX}%')
                 AND NOT EXISTS (
                   SELECT 1 FROM outbox earlier WHERE ${earlierBlocksSql('o', 'earlier')})
                 AND EXISTS (
                   SELECT 1 FROM outbox later
                    WHERE later.processed_at IS NULL AND later.dead_lettered_at IS NULL
                      AND ${earlierBlocksSql('later', 'o')})
               LIMIT ${OVERVIEW_MAX_AGGREGATES})`,
  deadAggregates: `SELECT COUNT(*) AS total,
                          COALESCE(SUM(EXISTS (
                            SELECT 1 FROM outbox l
                             WHERE l.aggregate_type = g.aggregate_type
                               AND l.aggregate_id = g.aggregate_id
                               AND l.dead_lettered_at IS NULL AND l.rowid > g.r)), 0) AS overtaken
                     FROM (SELECT aggregate_type, aggregate_id, MIN(rowid) AS r
                             FROM outbox
                            WHERE processed_at IS NULL AND dead_lettered_at IS NOT NULL
                            GROUP BY aggregate_type, aggregate_id
                            LIMIT ${OVERVIEW_MAX_AGGREGATES}) g`,
  // A dead-lettered NON-KDS row (order, item, payment...) with a later payment that is not
  // dead-lettered, delivered OR still queued. If the payment is delivered, the cloud has no
  // sequence check and records it in full, with an `order.overpaid` audit row when the dead event
  // was a line it never got; if it is still queued, the same will happen when it is sent.
  // MIN(rowid) is the earliest dead row: any live payment after it is out of order. The LIMIT sits
  // AFTER the EXISTS filter, so the cap counts matching aggregates and cannot hide any behind
  // dead-lettered aggregates that have no payment.
  deadWithLaterPayment: `SELECT COUNT(*) AS n FROM (
                           SELECT 1
                             FROM (SELECT aggregate_type, aggregate_id, MIN(rowid) AS r
                                     FROM outbox
                                    WHERE processed_at IS NULL AND dead_lettered_at IS NOT NULL
                                      AND event_type NOT IN (${KDS_IN})
                                    GROUP BY aggregate_type, aggregate_id) g
                            WHERE EXISTS (
                              SELECT 1 FROM outbox p
                               WHERE p.aggregate_type = g.aggregate_type
                                 AND p.aggregate_id = g.aggregate_id
                                 AND p.event_type = '${PAYMENT_EVENT}'
                                 AND p.dead_lettered_at IS NULL AND p.rowid > g.r)
                            LIMIT ${OVERVIEW_MAX_AGGREGATES})`,
} as const;

/**
 * Cuts what must never reach an operator screen out of free text: control characters, bearer
 * and JWT tokens, key=value secrets, e-mail addresses, uuids, long opaque strings and long digit
 * runs (card, phone, tax numbers). Bounded to EXAMPLE_MAX_CHARS.
 */
export function scrubReasonText(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f]+/g, ' ')
      .replace(/\bBearer\s+\S+/gi, 'Bearer <redacted>')
      // key=value, key: value and the JSON shapes {"password":"a b"} / "pin":"1234". The key's
      // quotes may be backslash-escaped, and the value may be a nested, escaped JSON string
      // ({"body":"{\"pin\":\"two words\"}"}, which may itself hold an escaped quote: the nested
      // value ends only at a backslash-quote followed by , } ] or the end) or hold an escaped
      // quote ("pa\"ss"). There is
      // deliberately no \b before the key: a word boundary would let managerPin and access_token
      // through. The cost is that a harmless word ending in a secret word followed by ':' or '='
      // (spin: 3) is redacted too; over-redaction is the safe side for an operator screen.
      .replace(
        /(token|secret|password|passwd|pwd|pin|api[_-]?key|authorization|credential)(?:\\*["'])?\s*[:=]\s*(?:\\+"[\s\S]*?\\+"(?=\s*(?:[,}\]]|$))|"(?:\\.|[^"\\])*"|'[^']*'|\S+)/gi,
        '$1=<redacted>'
      )
      .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, '<token>')
      .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
      .replace(/\b[A-Za-z0-9_-]{24,}\b/g, '<token>')
      .replace(/\d{6,}/g, '<n>')
      .slice(0, EXAMPLE_MAX_CHARS)
  );
}

const slug = (s: string): string => {
  const t = s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '_')
    .slice(0, 40);
  return t.length > 0 ? t : 'unknown';
};

/** A stable, low-cardinality code for a last_error / dead-letter reason. */
export function reasonCode(lastError: string | null): string {
  if (lastError === null || lastError === '') return 'no_reason_recorded';
  if (lastError.startsWith(HELD_PREFIX)) return 'held_licence';
  if (lastError.startsWith(QUARANTINE_PREFIX)) return 'quarantined';
  const rejected = /^Rejected by the cloud: (.*)$/s.exec(lastError);
  if (rejected) return `rejected:${slug(rejected[1] ?? '')}`;
  const retryable = /^Cloud rejected the event for now \(([^)]*)\)/.exec(lastError);
  if (retryable) return `rejected_retryable:${slug(retryable[1] ?? '')}`;
  const http = /^Cloud sync endpoint returned (\d{3})/.exec(lastError);
  if (http) return `http_${http[1]}`;
  if (lastError.startsWith('Unexpected 2xx answer')) return 'unexpected_2xx';
  // Written by skipOutboxEvent (Serbian text: 'Preskoceno rucno; ...').
  if (/^Presko/.test(lastError)) return 'skipped_by_operator';
  return 'other';
}

export interface OutboxOverview {
  generatedAt: string;
  counts: {
    pending: number;
    held: number;
    retrying: number;
    deadLettered: number;
    /** Capped at OVERVIEW_PROCESSED_CAP. */
    processedLast24h: number;
  };
  /** Oldest created_at among rows still waiting (pending, held, retrying); dead-lettered excluded. */
  oldestPendingCreatedAt: string | null;
  oldestPendingAgeSeconds: number;
  oldestDeadLetteredAt: string | null;
  byReason: Array<{
    code: string;
    count: number;
    deadLettered: number;
    /** The oldest row of the group: event/aggregate type and the scrubbed reason, nothing else. */
    example: { eventType: string; aggregateType: string; text: string };
  }>;
  /** True when more than OVERVIEW_MAX_REASON_GROUPS distinct reason heads existed. */
  reasonsTruncated: boolean;
  byEventType: Array<{
    eventType: string;
    total: number;
    pending: number;
    held: number;
    retrying: number;
    deadLettered: number;
  }>;
  /** Aggregates whose failing head holds back at least one later event of the same lane. */
  blockedAggregates: number;
  /** Aggregates with a dead-lettered row (they do not block; later events overtake them). */
  deadLetteredAggregates: number;
  /** Of those, aggregates where a later non-dead-lettered event exists (sent or queued). */
  deadLetteredAggregatesWithLaterEvents: number;
  /**
   * Aggregates with a dead-lettered non-KDS row AND a later payment that was not dead-lettered,
   * whether that payment was already delivered or is still queued. The cloud has no sequence
   * check, so it takes (or will take) the payment without the dead event (e.g. the till charged a
   * line the cloud never got) and its order total can be below what was paid. Counts only, no
   * ids; capped at OVERVIEW_MAX_AGGREGATES.
   */
  deadLetteredAggregatesWithLaterPayment: number;
}

interface StateRow {
  state: OverviewState;
  eventType: string;
  n: number;
  oldestCreatedAt: string | null;
  oldestDeadLetteredAt: string | null;
}

interface ReasonRow {
  state: OverviewState;
  n: number;
  eventType: string;
  aggregateType: string;
  text: string | null;
  firstRow: number;
}

export function getOutboxOverview(db: Database.Database, now = Date.now()): OutboxOverview {
  const stateRows = db.prepare(OVERVIEW_SQL.states).all() as StateRow[];

  const counts = { pending: 0, held: 0, retrying: 0, deadLettered: 0 };
  const types = new Map<string, OutboxOverview['byEventType'][number]>();
  let oldestWaiting: { ms: number; raw: string } | null = null;
  let oldestDead: string | null = null;
  for (const r of stateRows) {
    const key = r.state === 'dead_lettered' ? 'deadLettered' : r.state;
    counts[key] += r.n;
    const t = types.get(r.eventType) ?? {
      eventType: r.eventType,
      total: 0,
      pending: 0,
      held: 0,
      retrying: 0,
      deadLettered: 0,
    };
    t[key] += r.n;
    t.total += r.n;
    types.set(r.eventType, t);
    if (r.state === 'dead_lettered') {
      if (r.oldestDeadLetteredAt && (oldestDead === null || r.oldestDeadLetteredAt < oldestDead)) {
        oldestDead = r.oldestDeadLetteredAt;
      }
    } else if (r.oldestCreatedAt) {
      const ms = parseSqliteUtcMs(r.oldestCreatedAt);
      if (!Number.isNaN(ms) && (oldestWaiting === null || ms < oldestWaiting.ms)) {
        oldestWaiting = { ms, raw: r.oldestCreatedAt };
      }
    }
  }

  const reasonRows = db.prepare(OVERVIEW_SQL.reasons).all() as ReasonRow[];
  const byCode = new Map<string, { out: OutboxOverview['byReason'][number]; firstRow: number }>();
  for (const r of reasonRows) {
    const code = reasonCode(r.text);
    const dead = r.state === 'dead_lettered' ? r.n : 0;
    const cur = byCode.get(code);
    if (!cur) {
      byCode.set(code, {
        firstRow: r.firstRow,
        out: {
          code,
          count: r.n,
          deadLettered: dead,
          example: {
            eventType: r.eventType,
            aggregateType: r.aggregateType,
            text: scrubReasonText(r.text ?? ''),
          },
        },
      });
      continue;
    }
    cur.out.count += r.n;
    cur.out.deadLettered += dead;
    if (r.firstRow < cur.firstRow) {
      cur.firstRow = r.firstRow;
      cur.out.example = {
        eventType: r.eventType,
        aggregateType: r.aggregateType,
        text: scrubReasonText(r.text ?? ''),
      };
    }
  }

  const cutoff = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const processed = db.prepare(OVERVIEW_SQL.processed).get(cutoff) as { n: number };
  const blocked = db.prepare(OVERVIEW_SQL.blocked).get() as { n: number };
  const dead = db.prepare(OVERVIEW_SQL.deadAggregates).get() as {
    total: number;
    overtaken: number;
  };

  const deadPayment = db.prepare(OVERVIEW_SQL.deadWithLaterPayment).get() as { n: number };

  return {
    generatedAt: new Date(now).toISOString(),
    counts: { ...counts, processedLast24h: processed.n },
    oldestPendingCreatedAt: oldestWaiting?.raw ?? null,
    oldestPendingAgeSeconds: oldestWaiting ? Math.max(0, (now - oldestWaiting.ms) / 1000) : 0,
    oldestDeadLetteredAt: oldestDead,
    byReason: [...byCode.values()].map((v) => v.out).sort((a, b) => b.count - a.count),
    reasonsTruncated: reasonRows.length >= OVERVIEW_MAX_REASON_GROUPS,
    byEventType: [...types.values()]
      .sort((a, b) => b.total - a.total)
      .slice(0, OVERVIEW_MAX_EVENT_TYPES),
    blockedAggregates: blocked.n,
    deadLetteredAggregates: dead.total,
    deadLetteredAggregatesWithLaterEvents: dead.overtaken,
    deadLetteredAggregatesWithLaterPayment: deadPayment.n,
  };
}
