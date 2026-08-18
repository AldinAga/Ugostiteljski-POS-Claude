import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Min,
} from 'class-validator';

const TECHNICAL_STATUS_VALUES = ['ACTIVE', 'MAINTENANCE', 'LOCKED', 'DECOMMISSIONED'] as const;
const SUBSCRIPTION_STATUS_VALUES = ['TRIAL', 'ACTIVE', 'PAST_DUE', 'SUSPENDED', 'EXPIRED', 'CANCELLED'] as const;
const BILLING_MODE_VALUES = ['MANUAL', 'PROVIDER'] as const;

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

  @ApiPropertyOptional({ type: [String], description: 'Module keys from @pos/module-registry entitled by this plan' })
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

  @ApiPropertyOptional({ enum: BILLING_MODE_VALUES, description: 'Not yet backed by a column on `subscriptions` — accepted and validated, but not persisted. See report.' })
  @IsOptional()
  @IsIn(BILLING_MODE_VALUES as unknown as string[])
  billingMode?: (typeof BILLING_MODE_VALUES)[number];
}

export class UpdateCentralSubscriptionPlanDto {
  @ApiProperty()
  @IsUUID()
  planId!: string;
}

export class SetTenantModuleOverrideDto {
  @ApiProperty({ description: 'Force the module on (within plan entitlement) or off for this tenant' })
  @IsBoolean()
  enabled!: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  reason?: string;
}
