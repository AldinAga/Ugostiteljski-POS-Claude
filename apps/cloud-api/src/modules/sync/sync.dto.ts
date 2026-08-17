import { IsNotEmpty, IsObject, IsOptional, IsString, IsUUID } from 'class-validator';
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

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  occurredAt?: string;

  @ApiProperty()
  @IsObject()
  payload!: Record<string, unknown>;
}
