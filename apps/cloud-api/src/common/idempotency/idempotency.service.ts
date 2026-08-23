import { ConflictException, Injectable, Inject } from '@nestjs/common';
import * as crypto from 'node:crypto';
import * as schema from '../../database/schema';
import { and, eq } from 'drizzle-orm';

export interface IdempotencyCheckResult {
  cached: { status: number; body: unknown } | null;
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
    requestHash: string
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
      return this.resolveExisting(existing, requestHash);
    }

    // The SELECT above is only a fast path. Two concurrent requests carrying
    // the same Idempotency-Key can both observe `existing === undefined`, so
    // the reservation itself must be atomic: ON CONFLICT DO NOTHING makes the
    // unique index (idempotency_keys_tenant_key_idx) the arbiter instead of
    // letting the loser blow up with a raw constraint-violation 500 — which
    // would defeat the very double-click protection this service provides.
    const [inserted] = await this.db
      .insert(schema.idempotencyKeys)
      .values({
        id: crypto.randomUUID(),
        tenantId,
        idempotencyKey,
        commandType,
        requestHash,
        createdAt: new Date(),
      })
      .onConflictDoNothing({
        target: [schema.idempotencyKeys.tenantId, schema.idempotencyKeys.idempotencyKey],
      })
      .returning();

    if (inserted) {
      return { cached: null };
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

    return this.resolveExisting(winner, requestHash);
  }

  private resolveExisting(row: any, requestHash: string): IdempotencyCheckResult {
    if (row.requestHash !== requestHash) {
      throw new ConflictException('IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD');
    }
    if (row.responseStatus !== null && row.responseStatus !== undefined) {
      return { cached: { status: row.responseStatus, body: row.responseBody } };
    }
    // Reserved but not yet completed (e.g. concurrent in-flight request) — treat as not-yet-cached.
    return { cached: null };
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
