import { IsDateString, IsNotEmpty, IsObject, IsOptional, IsString, IsUUID } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * One envelope from a Site Gateway's outbox worker (Phase 0 §19 event envelope,
 * §24 Gateway -> Cloud sync). `eventId` is the Gateway-issued outbox row id and is
 * the idempotency key for this endpoint — see SyncService.ingestEvent.
 */
export class SyncEventDto {
  @ApiProperty({ description: 'Stable event id, generated once by the Gateway outbox writer' })
  @IsString()
  @IsNotEmpty()
  eventId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  gatewayId?: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  aggregateType!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  aggregateId!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  eventType!: string;

  /**
   * Validated as a real ISO-8601 date at the DTO boundary, not just as a string.
   * SyncService.ingestEvent applies the event's BUSINESS EFFECT before writing the
   * inbox row, and `new Date(occurredAt)` is only evaluated on that INSERT — so a
   * malformed value used to produce an Invalid Date that failed *after* the effect
   * had already landed: the effect stuck, the inbox row never did, the request 500'd,
   * and the Gateway's outbox worker retried forever. Rejecting it here turns that into
   * a clean 400 before `applyEvent` is ever reached.
   */
  @ApiPropertyOptional({
    description: 'ISO-8601 timestamp of when the event occurred on the Gateway',
  })
  @IsOptional()
  @IsDateString()
  occurredAt?: string;

  @ApiProperty()
  @IsObject()
  payload!: Record<string, unknown>;
}
