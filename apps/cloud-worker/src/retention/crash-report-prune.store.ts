import { Client } from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { databaseConfig } from '../config/index.js';

/**
 * A stable, arbitrary advisory-lock key for the crash-report prune job.
 *
 * Postgres advisory locks share one flat 64-bit-key namespace per database —
 * there is no built-in per-feature scoping — so this constant just has to be
 * unique among whatever this codebase ever locks with `pg_advisory_lock`.
 * Nothing else in this repo currently takes an advisory lock (verified: no
 * other `pg_advisory_lock`/`pg_try_advisory_lock` call site), so any
 * distinctive number is safe; kept well inside the JS safe-integer range so
 * it round-trips through node-postgres without bigint handling.
 */
const CRASH_REPORT_PRUNE_LOCK_KEY = 279_461_004;

/**
 * Everything the prune job needs from the database, expressed as an
 * interface so the batching/looping logic (CrashReportPruneWorker) is
 * unit-testable without a live Postgres — matching the DeliveryStore /
 * ReceiptScheduler pattern already used for the notification workers in this
 * app.
 */
export interface CrashReportPruneStore {
  /**
   * Take the cross-process prune lock for this run. Returns false when
   * another worker instance already holds it — the caller must skip this
   * run rather than block, so two replicas' daily schedules landing at the
   * same moment do not both scan/delete concurrently (PLAN.md B3).
   */
  tryAcquireLock(): Promise<boolean>;
  /** Release the lock taken by tryAcquireLock(). No-op if never acquired. */
  releaseLock(): Promise<void>;
  /**
   * Delete up to `limit` rows whose `last_reported_at` is older than
   * `cutoff`, re-checking the cutoff against each row's CURRENT value at
   * delete time (not just at candidate-selection time) — see the
   * PgCrashReportPruneStore implementation for why this two-step shape is
   * required, not merely a style choice (PLAN.md R4 point 6).
   *
   * Returns the number of rows actually removed, which may be less than
   * `limit` — including 0, when every originally-selected candidate was
   * re-reported (and so no longer qualifies) before the delete executed.
   */
  deleteBatch(cutoff: Date, limit: number): Promise<number>;
  /** Release any held connection/resources. Safe to call multiple times. */
  close(): Promise<void>;
}

/**
 * Real, Postgres-backed implementation.
 *
 * Uses a DEDICATED `pg.Client` (not the shared pool `getDb()` returns
 * elsewhere in this app), and keeps it open for the whole run. This is
 * required, not incidental: `pg_advisory_lock`/`pg_try_advisory_lock` are
 * SESSION-scoped — the lock lives on whichever physical connection took it,
 * and is released by `pg_advisory_unlock` on THAT SAME connection (or when
 * the session ends). A pooled `Pool#query()` call may run on a different
 * connection each time, which would silently take the lock on one
 * connection and try to release it on another, or return the connection to
 * the pool for some *other* job while still "holding" the lock — so this
 * store manages its own connection end-to-end instead.
 */
export class PgCrashReportPruneStore implements CrashReportPruneStore {
  private client: Client | null = null;
  private db: NodePgDatabase<typeof schema> | null = null;

  constructor(private readonly connectionString: string = databaseConfig.url ?? '') {}

  private async connection(): Promise<NodePgDatabase<typeof schema>> {
    if (!this.db) {
      const client = new Client({ connectionString: this.connectionString });
      await client.connect();
      this.client = client;
      this.db = drizzle(client, { schema });
    }
    return this.db;
  }

  async tryAcquireLock(): Promise<boolean> {
    const db = await this.connection();
    const result = await db.execute<{ locked: boolean }>(
      sql`select pg_try_advisory_lock(${CRASH_REPORT_PRUNE_LOCK_KEY}) as locked`
    );
    return Boolean(result.rows[0]?.locked);
  }

  async releaseLock(): Promise<void> {
    if (!this.db) return;
    await this.db.execute(sql`select pg_advisory_unlock(${CRASH_REPORT_PRUNE_LOCK_KEY})`);
  }

  /**
   * The batched, cutoff-rechecking delete (PLAN.md R4 point 6).
   *
   * The inner SELECT picks up to `limit` candidate ids using the
   * `crash_reports_last_reported_at_idx` index (Task 1) — this is just
   * "which rows, at most how many, in what order", identical in spirit to
   * the plan's own inline example.
   *
   * The load-bearing part is the OUTER `WHERE ... AND last_reported_at <
   * cutoff`, repeated on the delete itself rather than trusting the id list
   * alone. Postgres's DELETE/UPDATE under READ COMMITTED re-evaluates a
   * statement's own WHERE clause against a row's latest COMMITTED version
   * when it finds that row was concurrently modified since the statement's
   * snapshot was taken (the "EvalPlanQual" mechanism) — but it only
   * re-checks conditions that are actually IN that statement's WHERE
   * clause. A bare `WHERE id IN (<snapshotted id list>)` has no
   * `last_reported_at` term left to re-check, so a row whose
   * `last_reported_at` was advanced by a concurrent ingest upsert AFTER the
   * inner SELECT's snapshot but BEFORE this row is actually deleted would
   * still be deleted — the id matched, and that is the only thing the outer
   * WHERE would still be asking. Repeating the cutoff predicate on the
   * outer DELETE gives Postgres something real to re-check per row, so a
   * re-reported row survives even when it was already selected as a
   * candidate. This exact race is what
   * `crash-report-prune.store.test.ts` / `CrashReportPruneWorker.test.ts`
   * exercise against `FakeCrashReportPruneStore`, which models this same
   * select-then-recheck shape.
   */
  async deleteBatch(cutoff: Date, limit: number): Promise<number> {
    const db = await this.connection();
    const result = await db.execute(sql`
      delete from crash_reports
      where id in (
        select id from crash_reports
        where last_reported_at < ${cutoff}
        order by last_reported_at
        limit ${limit}
      )
      and last_reported_at < ${cutoff}
    `);
    return result.rowCount ?? 0;
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.db = null;
    if (client) {
      await client.end();
    }
  }
}

/**
 * In-memory double for tests. Models the SAME two-phase shape as
 * PgCrashReportPruneStore.deleteBatch (select candidates by cutoff, THEN
 * recheck the cutoff against each row's current state before actually
 * removing it) so a test can inject a "concurrent upsert" between the two
 * phases via `simulateConcurrentUpdate` and assert the row survives —
 * exercising the exact defect PLAN.md R4 point 6 exists to prevent, without
 * a live Postgres.
 */
export class FakeCrashReportPruneStore implements CrashReportPruneStore {
  readonly rows = new Map<string, { id: string; lastReportedAt: Date }>();
  private locked = false;
  closeCalls = 0;

  /**
   * Test hook: called with the ids selected as candidates for the CURRENT
   * deleteBatch() call, after phase 1 (select) but before phase 2 (recheck
   * + delete). Use it to mutate `rows` — e.g. advance a candidate's
   * `lastReportedAt` — to simulate a concurrent upsert racing the prune.
   */
  onAfterSelect: ((candidateIds: string[]) => void) | null = null;

  seed(rows: Array<{ id: string; lastReportedAt: Date }>): void {
    for (const row of rows) {
      this.rows.set(row.id, { ...row });
    }
  }

  async tryAcquireLock(): Promise<boolean> {
    if (this.locked) return false;
    this.locked = true;
    return true;
  }

  async releaseLock(): Promise<void> {
    this.locked = false;
  }

  async deleteBatch(cutoff: Date, limit: number): Promise<number> {
    // Phase 1 — mirrors the inner SELECT: snapshot candidates by cutoff,
    // oldest first, capped at `limit`.
    const candidateIds = [...this.rows.values()]
      .filter((row) => row.lastReportedAt.getTime() < cutoff.getTime())
      .sort((a, b) => a.lastReportedAt.getTime() - b.lastReportedAt.getTime())
      .slice(0, limit)
      .map((row) => row.id);

    this.onAfterSelect?.(candidateIds);

    // Phase 2 — mirrors the outer DELETE's repeated `last_reported_at <
    // cutoff` predicate: re-read each candidate's CURRENT state and only
    // delete it if it still qualifies.
    let deleted = 0;
    for (const id of candidateIds) {
      const current = this.rows.get(id);
      if (current && current.lastReportedAt.getTime() < cutoff.getTime()) {
        this.rows.delete(id);
        deleted++;
      }
    }
    return deleted;
  }

  async close(): Promise<void> {
    this.closeCalls++;
  }
}
