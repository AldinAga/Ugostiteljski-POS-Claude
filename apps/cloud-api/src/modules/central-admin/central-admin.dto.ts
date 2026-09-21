import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { CRASH_REPORT_APPS } from '@pos/contracts';
import { Type } from 'class-transformer';
import {
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';

const TECHNICAL_STATUS_VALUES = ['ACTIVE', 'MAINTENANCE', 'LOCKED', 'DECOMMISSIONED'] as const;
const SUBSCRIPTION_STATUS_VALUES = [
  'TRIAL',
  'ACTIVE',
  'PAST_DUE',
  'SUSPENDED',
  'EXPIRED',
  'CANCELLED',
] as const;
const BILLING_MODE_VALUES = ['MANUAL', 'PROVIDER'] as const;

/**
 * Shared `?page=&pageSize=` query contract for every paginated `/central/*` list
 * endpoint. Declared as a DTO (rather than hand-rolled `Number(page)` in each
 * controller) so the app's global ValidationPipe — `transform: true` +
 * `enableImplicitConversion` — does the coercion: a non-numeric value like
 * `?page=abc` becomes NaN, fails `@IsInt()`, and is rejected with a 400 BEFORE it
 * can reach a service and end up as `.limit(NaN).offset(NaN)` in the driver.
 * Mirrors the pagination DTOs already used by the payments module.
 */
export class CentralPaginationQueryDto {
  @ApiPropertyOptional({ description: 'Page number (1-based)', default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ description: 'Rows per page', default: 50, minimum: 1, maximum: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  pageSize?: number;
}

export class ListCentralTenantsDto extends CentralPaginationQueryDto {
  @ApiPropertyOptional({ description: 'Free-text search over tenant name/slug' })
  @IsOptional()
  @IsString()
  q?: string;
}

/**
 * Frontend `DeviceType` values accepted by `?type=`. These are the FRONTEND names
 * (the values central-admin-web's type dropdown offers), not `devices.device_type`
 * DB enum values — CentralDeviceService owns the translation.
 */
const DEVICE_TYPE_VALUES = ['GATEWAY', 'POS', 'KDS', 'OWNER_MOBILE', 'OTHER'] as const;

export class ListCentralDevicesDto extends CentralPaginationQueryDto {
  @ApiPropertyOptional({ description: 'Restrict the cross-tenant fleet view to one tenant' })
  @IsOptional()
  @IsString()
  tenantId?: string;

  @ApiPropertyOptional({
    description: 'Free-text search over device name / tenant name / location name',
  })
  @IsOptional()
  @IsString()
  q?: string;

  @ApiPropertyOptional({
    enum: DEVICE_TYPE_VALUES,
    description: 'Restrict to one frontend DeviceType',
  })
  @IsOptional()
  @IsIn(DEVICE_TYPE_VALUES as unknown as string[])
  type?: (typeof DEVICE_TYPE_VALUES)[number];
}

export class ListCentralSubscriptionsDto extends CentralPaginationQueryDto {
  @ApiPropertyOptional({ description: 'Free-text search over tenant name / plan name' })
  @IsOptional()
  @IsString()
  q?: string;
}

export class ListCentralLocationsDto extends CentralPaginationQueryDto {
  @ApiPropertyOptional({ description: 'Restrict the cross-tenant location view to one tenant' })
  @IsOptional()
  @IsString()
  tenantId?: string;

  @ApiPropertyOptional({ description: 'Free-text search over location name / tenant name / city' })
  @IsOptional()
  @IsString()
  q?: string;
}

export class ListCentralAuditDto extends CentralPaginationQueryDto {
  @ApiPropertyOptional({ description: 'Restrict the cross-tenant audit feed to one tenant' })
  @IsOptional()
  @IsString()
  tenantId?: string;

  @ApiPropertyOptional({
    description: 'Free-text search over action / actor id / tenant name / resource type',
  })
  @IsOptional()
  @IsString()
  q?: string;
}

/**
 * `?app=&from=&to=&cursor=&limit=` for `GET /central/crash-reports`. Unlike
 * every other `/central/*` list route, this one is keyset- not offset-paged
 * (PLAN.md R4 point 5 — `crash_reports` is inserted into continuously, so
 * offset paging would skip and repeat incidents), so it deliberately does
 * NOT extend `CentralPaginationQueryDto`.
 */
export class ListCrashReportsDto {
  @ApiPropertyOptional({ enum: CRASH_REPORT_APPS, description: 'Restrict to one client app' })
  @IsOptional()
  @IsIn(CRASH_REPORT_APPS as unknown as string[])
  app?: (typeof CRASH_REPORT_APPS)[number];

  @ApiPropertyOptional({
    description: 'Inclusive lower bound on last_reported_at (server receipt clock), ISO 8601',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  from?: string;

  @ApiPropertyOptional({
    description: 'Inclusive upper bound on last_reported_at (server receipt clock), ISO 8601',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  to?: string;

  @ApiPropertyOptional({ description: "Opaque keyset cursor from a previous page's next_cursor" })
  @IsOptional()
  @IsString()
  cursor?: string;

  @ApiPropertyOptional({ description: 'Rows per page', default: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class UpdateTenantStatusDto {
  @ApiPropertyOptional({ enum: SUBSCRIPTION_STATUS_VALUES })
  @IsOptional()
  @IsIn(SUBSCRIPTION_STATUS_VALUES as unknown as string[])
  subscriptionStatus?: (typeof SUBSCRIPTION_STATUS_VALUES)[number];

  @ApiPropertyOptional({ enum: TECHNICAL_STATUS_VALUES })
  @IsOptional()
  @IsIn(TECHNICAL_STATUS_VALUES as unknown as string[])
  technicalStatus?: (typeof TECHNICAL_STATUS_VALUES)[number];
}

export class CreateCentralPlanDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  code!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiProperty()
  @IsInt()
  @Min(0)
  priceMonthlyCents!: number;

  @ApiPropertyOptional({
    type: [String],
    description: 'Module keys from @pos/module-registry entitled by this plan',
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsString({ each: true })
  features?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateCentralPlanDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  code?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  priceMonthlyCents?: number;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsString({ each: true })
  features?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class CreateCentralSubscriptionDto {
  @ApiProperty()
  @IsUUID()
  tenantId!: string;

  @ApiProperty()
  @IsUUID()
  planId!: string;

  @ApiPropertyOptional({
    enum: BILLING_MODE_VALUES,
    description:
      'Not yet backed by a column on `subscriptions` — accepted and validated, but not persisted. See report.',
  })
  @IsOptional()
  @IsIn(BILLING_MODE_VALUES as unknown as string[])
  billingMode?: (typeof BILLING_MODE_VALUES)[number];
}

export class UpdateCentralSubscriptionPlanDto {
  @ApiProperty()
  @IsUUID()
  planId!: string;
}

export class RenewCentralSubscriptionDto {
  @ApiProperty({ description: 'New currentPeriodEnd, ISO 8601' })
  @IsISO8601({ strict: true })
  periodEnd!: string;
}

/** ADR-0021 — a device's assigned release/rollout channel. */
const DEVICE_UPDATE_CHANNEL_VALUES = ['internal', 'pilot', 'stable'] as const;

export class SetDeviceUpdateChannelDto {
  @ApiProperty({ enum: DEVICE_UPDATE_CHANNEL_VALUES })
  @IsIn(DEVICE_UPDATE_CHANNEL_VALUES as unknown as string[])
  channel!: (typeof DEVICE_UPDATE_CHANNEL_VALUES)[number];
}

export class SetTenantModuleOverrideDto {
  @ApiProperty({
    description: 'Force the module on (within plan entitlement) or off for this tenant',
  })
  @IsBoolean()
  enabled!: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  reason?: string;
}
