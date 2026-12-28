import { ConflictException, Injectable, Inject } from '@nestjs/common';
import * as crypto from 'node:crypto';
import * as schema from '../../database/schema';
import { and, eq, isNull } from 'drizzle-orm';

/**
 * A reservation that never got a response (the process died mid-request) is taken over after this
 * long. Shorter would let a slow but alive first request be executed twice; longer would keep a
 * client waiting after a crash. A request that fails with an error releases its reservation at once.
 */
export const IN_FLIGHT_STALE_MS = 2 * 60 * 1000;

export interface IdempotencyCheckResult {
  cached: { status: number; body: unknown } | null;
  /** Identifies THIS request's reservation; only it may release the key if the handler fails. */
  reservedAt?: Date;
}

export interface ReserveOptions {
  replaySafe?: boolean;
}

@Injectable()
export class IdempotencyService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  hashRequestBody(body: unknown): string {
    return crypto
      .createHash('sha256')
      .update(JSON.stringify(body ?? {}))
      .digest('hex');
  }

  async checkAndReserve(
    tenantId: string,
    idempotencyKey: string,
    commandType: string,
    requestHash: string,
    options: ReserveOptions = {}
  ): Promise<IdempotencyCheckResult> {
    const [existing] = await this.db
      .select()
      .from(schema.idempotencyKeys)
      .where(
        and(
          eq(schema.idempotencyKeys.tenantId, tenantId),
          eq(schema.idempotencyKeys.idempotencyKey, idempotencyKey)
        )
      )
      .limit(1);

    if (existing) {
      return this.resolveExisting(existing, requestHash, options);
    }

    // The SELECT above is only a fast path. Two concurrent requests carrying
    // the same Idempotency-Key can both observe `existing === undefined`, so
    // the reservation itself must be atomic: ON CONFLICT DO NOTHING makes the
    // unique index (idempotency_keys_tenant_key_idx) the arbiter instead of
    // letting the loser blow up with a raw constraint-violation 500 — which
    // would defeat the very double-click protection this service provides.
    const reservedAt = new Date();
    const [inserted] = await this.db
      .insert(schema.idempotencyKeys)
      .values({
        id: crypto.randomUUID(),
        tenantId,
        idempotencyKey,
        commandType,
        requestHash,
        createdAt: reservedAt,
      })
      .onConflictDoNothing({
        target: [schema.idempotencyKeys.tenantId, schema.idempotencyKeys.idempotencyKey],
      })
      .returning();

    if (inserted) {
      return { cached: null, reservedAt };
    }

    // Lost the reservation race — the concurrent duplicate is semantically
    // identical to an already-reserved key, so read back the winner's row and
    // apply exactly the same rules as the fast path above.
    const [winner] = await this.db
      .select()
      .from(schema.idempotencyKeys)
      .where(
        and(
          eq(schema.idempotencyKeys.tenantId, tenantId),
          eq(schema.idempotencyKeys.idempotencyKey, idempotencyKey)
        )
      )
      .limit(1);

    // Extremely unlikely (the winner's row was deleted between the failed
    // insert and this read) — proceed rather than fabricate a conflict.
    if (!winner) return { cached: null };

    return this.resolveExisting(winner, requestHash, options);
  }

  private async resolveExisting(
    row: any,
    requestHash: string,
    options: ReserveOptions
  ): Promise<IdempotencyCheckResult> {
    if (row.requestHash !== requestHash) {
      throw new ConflictException('IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD');
    }
    if (row.responseStatus !== null && row.responseStatus !== undefined) {
      return { cached: { status: row.responseStatus, body: row.responseBody } };
    }
    // Reserved but not completed: the first request is still running. Running the handler a second
    // time is what created a surplus order, so the duplicate is told to wait and retry.
    const reservedAt = row.createdAt ? new Date(row.createdAt).getTime() : Date.now();
    if (Date.now() - reservedAt < IN_FLIGHT_STALE_MS) {
      throw new ConflictException('IDEMPOTENCY_REQUEST_IN_PROGRESS');
    }
    // Abandoned (the first request may or may not have committed). Only a replay-safe command is
    // run again; any other one could duplicate what the first run already did (a second order), so
    // the client is told the outcome is unknown and has to look at the state itself.
    if (!options.replaySafe) throw new ConflictException('IDEMPOTENCY_OUTCOME_UNKNOWN');
    // Take it over with a compare-and-set on the reservation time, so two retries arriving
    // together can not both win it.
    const reservedAtNew = new Date();
    const claimed = await this.db
      .update(schema.idempotencyKeys)
      .set({ createdAt: reservedAtNew })
      .where(
        and(
          eq(schema.idempotencyKeys.tenantId, row.tenantId),
          eq(schema.idempotencyKeys.id, row.id),
          isNull(schema.idempotencyKeys.responseStatus),
          eq(schema.idempotencyKeys.createdAt, row.createdAt)
        )
      )
      .returning();
    if (claimed.length === 0) throw new ConflictException('IDEMPOTENCY_REQUEST_IN_PROGRESS');
    return { cached: null, reservedAt: reservedAtNew };
  }

  /** The handler failed: free the key so the client's retry runs instead of waiting for the stale timeout. */
  async release(tenantId: string, idempotencyKey: string, reservedAt: Date): Promise<void> {
    await this.db.delete(schema.idempotencyKeys).where(
      and(
        eq(schema.idempotencyKeys.tenantId, tenantId),
        eq(schema.idempotencyKeys.idempotencyKey, idempotencyKey),
        // Only the reservation this request made: a slow first request that fails after a retry
        // took the key over must not delete the retry's reservation.
        eq(schema.idempotencyKeys.createdAt, reservedAt),
        isNull(schema.idempotencyKeys.responseStatus)
      )
    );
  }

  async storeResponse(
    tenantId: string,
    idempotencyKey: string,
    status: number,
    body: unknown
  ): Promise<void> {
    await this.db
      .update(schema.idempotencyKeys)
      .set({ responseStatus: status, responseBody: body })
      .where(
        and(
          eq(schema.idempotencyKeys.tenantId, tenantId),
          eq(schema.idempotencyKeys.idempotencyKey, idempotencyKey)
        )
      );
  }
}
