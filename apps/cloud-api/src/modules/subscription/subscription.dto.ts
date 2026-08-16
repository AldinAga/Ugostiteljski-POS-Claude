import { IsInt, IsNotEmpty, IsObject, IsOptional, IsString, IsUUID, Min } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateSubscriptionDto {
  @ApiProperty()
  @IsUUID()
  tenantId!: string;

  @ApiProperty()
  @IsUUID()
  planId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  status?: string;

  @ApiPropertyOptional({ description: 'Početak tekućeg perioda (ISO datum)' })
  @IsOptional()
  @IsString()
  currentPeriodStart?: string;

  @ApiPropertyOptional({ description: 'Kraj tekućeg perioda (ISO datum)' })
  @IsOptional()
  @IsString()
  currentPeriodEnd?: string;

  @ApiPropertyOptional({ description: 'Kraj probnog perioda (ISO datum)' })
  @IsOptional()
  @IsString()
  trialEnd?: string;
}

export class UpdateSubscriptionPlanDto {
  @ApiProperty()
  @IsUUID()
  planId!: string;
}

export class CreatePlanDto {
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

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  features?: Record<string, unknown>;
}

export class VerifyEntitlementDto {
  @ApiProperty()
  @IsObject()
  payload!: Record<string, unknown>;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  signature!: string;
}
