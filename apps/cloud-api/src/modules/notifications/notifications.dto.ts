import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

const SEVERITIES = ['info', 'warning', 'high', 'critical'] as const;
const CHANNELS = ['in_app', 'push', 'email'] as const;
const PLATFORMS = ['android', 'ios', 'web'] as const;

// ---------------------------------------------------------------------------
// Notification rules (EPIC-621)
// ---------------------------------------------------------------------------

export class UpdateNotificationRuleDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsIn(SEVERITIES)
  severity?: (typeof SEVERITIES)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsArray()
  @IsIn(CHANNELS, { each: true })
  channels?: Array<(typeof CHANNELS)[number]>;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  cooldownSeconds?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  conditions?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Notification preferences (EPIC-623 / §26)
// ---------------------------------------------------------------------------

export class SetNotificationPreferenceDto {
  @ApiProperty({ description: "Event type or '*' for a catch-all default" })
  @IsString()
  @IsNotEmpty()
  eventType!: string;

  @ApiProperty()
  @IsIn(CHANNELS)
  channel!: (typeof CHANNELS)[number];

  @ApiProperty()
  @IsBoolean()
  enabled!: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsIn(SEVERITIES)
  minSeverity?: (typeof SEVERITIES)[number];
}

// ---------------------------------------------------------------------------
// Push tokens (§49)
// ---------------------------------------------------------------------------

export class RegisterPushTokenDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  token!: string;

  @ApiProperty()
  @IsIn(PLATFORMS)
  platform!: (typeof PLATFORMS)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  deviceId?: string;
}

// ---------------------------------------------------------------------------
// Listing notifications (EPIC-620)
// ---------------------------------------------------------------------------

export class ListNotificationsQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsIn(['active', 'recovered'])
  status?: 'active' | 'recovered';

  @ApiPropertyOptional()
  @IsOptional()
  @IsIn(SEVERITIES)
  minSeverity?: (typeof SEVERITIES)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  locationId?: string;

  @ApiPropertyOptional({ description: 'Broj stranice (1-based)', default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ description: 'Broj redova po strani', default: 50, maximum: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  pageSize?: number;
}
