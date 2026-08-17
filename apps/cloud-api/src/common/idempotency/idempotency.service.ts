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
    return crypto.createHash('sha256').update(JSON.stringify(body ?? {})).digest('hex');
  }

  async checkAndReserve(
    tenantId: string,
    idempotencyKey: string,
    commandType: string,
    requestHash: string,
  ): Promise<IdempotencyCheckResult> {
    const [existing] = await this.db
      .select()
      .from(schema.idempotencyKeys)
      .where(and(eq(schema.idempotencyKeys.tenantId, tenantId), eq(schema.idempotencyKeys.idempotencyKey, idempotencyKey)))
      .limit(1);

    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new ConflictException('IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD');
      }
      if (existing.responseStatus !== null) {
        return { cached: { status: existing.responseStatus, body: existing.responseBody } };
      }
      // Reserved but not yet completed (e.g. concurrent in-flight request) — treat as not-yet-cached.
      return { cached: null };
    }

    await this.db.insert(schema.idempotencyKeys).values({
      id: crypto.randomUUID(),
      tenantId,
      idempotencyKey,
      commandType,
      requestHash,
      createdAt: new Date(),
    });
    return { cached: null };
  }

  async storeResponse(tenantId: string, idempotencyKey: string, status: number, body: unknown): Promise<void> {
    await this.db
      .update(schema.idempotencyKeys)
      .set({ responseStatus: status, responseBody: body })
      .where(and(eq(schema.idempotencyKeys.tenantId, tenantId), eq(schema.idempotencyKeys.idempotencyKey, idempotencyKey)));
  }
}
