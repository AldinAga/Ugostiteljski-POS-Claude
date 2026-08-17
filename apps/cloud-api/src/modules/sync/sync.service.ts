import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import * as schema from '../../database/schema';
import { SyncEventDto } from './sync.dto';

export interface SyncIngestResult {
  status: 'accepted' | 'duplicate';
  eventId: string;
}

/**
 * Cloud-side inbox for the Site Gateway's transactional-outbox worker
 * (Phase 0 §22 inbox/dedup, §24 Gateway -> Cloud sync).
 *
 * Idempotency shape mirrors IdempotencyService (apps/cloud-api/src/common/idempotency)
 * but is adapted for event sync rather than HTTP request/response caching: there is no
 * response body to replay, just an at-least-once event stream that must collapse to
 * exactly-once application. The unique (tenant_id, event_id) constraint on
 * sync_inbox_events is the actual dedup boundary — `onConflictDoNothing` makes a
 * redelivery a true no-op at the database level, race-safe under concurrent retries.
 */
@Injectable()
export class SyncService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async ingestEvent(tenantId: string | undefined, dto: SyncEventDto): Promise<SyncIngestResult> {
    const effectiveTenantId = dto.tenantId ?? tenantId;
    if (!effectiveTenantId) {
      throw new BadRequestException('SYNC_EVENT_MISSING_TENANT_ID');
    }

    const inserted = await this.db
      .insert(schema.syncInboxEvents)
      .values({
        tenantId: effectiveTenantId,
        eventId: dto.eventId,
        gatewayId: dto.gatewayId,
        aggregateType: dto.aggregateType,
        aggregateId: dto.aggregateId,
        eventType: dto.eventType,
        payload: dto.payload,
        occurredAt: dto.occurredAt ? new Date(dto.occurredAt) : undefined,
      })
      .onConflictDoNothing({
        target: [schema.syncInboxEvents.tenantId, schema.syncInboxEvents.eventId],
      })
      .returning({ id: schema.syncInboxEvents.id });

    if (inserted.length === 0) {
      // Row already existed for (tenantId, eventId) — this is a replayed delivery
      // (e.g. the Gateway retried after a timeout even though the cloud had already
      // committed it). Acknowledge as duplicate so the Gateway can safely mark its
      // outbox row delivered without double-applying anything.
      return { status: 'duplicate', eventId: dto.eventId };
    }

    return { status: 'accepted', eventId: dto.eventId };
  }
}
