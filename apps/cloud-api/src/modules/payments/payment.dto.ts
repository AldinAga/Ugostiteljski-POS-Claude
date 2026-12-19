import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreatePaymentMethodDto {
  @ApiProperty()
  @IsUUID()
  tenantId!: string;

  @ApiProperty({ description: 'Jedinstveni kod (npr. cash, card)' })
  @IsString()
  @IsNotEmpty()
  code!: string;

  @ApiProperty({ description: 'Naziv načina plaćanja' })
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiPropertyOptional({ description: 'Tip načina plaćanja' })
  @IsOptional()
  @IsString()
  type?: string;

  @ApiPropertyOptional({ description: 'Zahteva li referencu (broj transakcije)' })
  @IsOptional()
  @IsBoolean()
  requiresReference?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  displayOrder?: number;

  @ApiPropertyOptional({ description: 'Podešavanja načina plaćanja' })
  @IsOptional()
  @IsObject()
  settings?: Record<string, unknown>;
}

/** The columns are integer (int4): a larger amount would be a Postgres error, i.e. a 500. */
const INT4_MAX = 2_147_483_647;

export class AllocationDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  orderItemId?: string;

  @ApiProperty({ description: 'Iznos u minor jedinicama (veći od nule)' })
  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  amountMinor!: number;
}

export class CapturePaymentDto {
  @ApiProperty()
  @IsUUID()
  tenantId!: string;

  @ApiProperty()
  @IsUUID()
  locationId!: string;

  @ApiProperty()
  @IsUUID()
  orderId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  paymentMethodId?: string;

  @ApiPropertyOptional({ description: 'Tip metode (fallback ako nema paymentMethodId)' })
  @IsOptional()
  @IsString()
  methodType?: string;

  @ApiProperty({ description: 'Iznos naplate u minor jedinicama' })
  @IsInt()
  @Min(0)
  @Max(INT4_MAX)
  amountMinor!: number;

  @ApiPropertyOptional({ description: 'Napojnica u minor jedinicama' })
  @IsOptional()
  @IsInt()
  @Min(0)
  tipMinor?: number;

  @ApiPropertyOptional({ default: 'RSD' })
  @IsOptional()
  @IsString()
  currency?: string;

  @ApiPropertyOptional({ description: 'Referenca plaćanja' })
  @IsOptional()
  @IsString()
  reference?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  cashSessionId?: string;

  @ApiPropertyOptional({ type: [AllocationDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => AllocationDto)
  allocations?: AllocationDto[];
}

export class OpenCashSessionDto {
  @ApiProperty()
  @IsUUID()
  tenantId!: string;

  @ApiProperty()
  @IsUUID()
  locationId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @ApiPropertyOptional({ description: 'Početni iznos u kasirici', default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  openingFloatMinor?: number;

  @ApiPropertyOptional({ default: 'RSD' })
  @IsOptional()
  @IsString()
  currency?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;
}

export class CloseCashSessionDto {
  @ApiProperty({ description: 'Izbrojan iznos na zatvaranju u minor jedinicama' })
  @IsInt()
  @Min(0)
  closingCountMinor!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;
}

export class CreateCashMovementDto {
  @ApiProperty({ enum: ['pay_in', 'pay_out', 'refund', 'tip'] })
  @IsString()
  @IsNotEmpty()
  type!: string;

  @ApiProperty({ description: 'Iznos u minor jedinicama' })
  @IsInt()
  @Min(0)
  amountMinor!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  paymentId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;

  @ApiPropertyOptional({
    description:
      'Ključ idempotentnosti (jedinstven po tenant-u): ponovljen zahtev vraća prvo kretanje.',
  })
  // Trimmed first, so "  " is empty and a key with stray spaces is the same key. The charset is
  // what the till sends (`fiscal-refund-cashout:<uuid>`); 100 is the column width (varchar(100)).
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  @Matches(/^[A-Za-z0-9_:.-]+$/, {
    message: 'idempotencyKey sme da sadrži samo slova, cifre i - _ : .',
  })
  idempotencyKey?: string;
}

export class ApplyDiscountDto {
  @ApiProperty()
  @IsUUID()
  tenantId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  orderId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  orderItemId?: string;

  @ApiPropertyOptional({ description: 'Kod popusta' })
  @IsOptional()
  @IsString()
  code?: string;

  @ApiProperty({ description: 'Naziv popusta' })
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiPropertyOptional({ description: 'Procenat u baznim poenima' })
  @IsOptional()
  @IsInt()
  @Min(0)
  percentBps?: number;

  @ApiPropertyOptional({ description: 'Iznos popusta u minor jedinicama' })
  @IsOptional()
  @IsInt()
  @Min(0)
  amountMinor?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  reason?: string;
}

export class ListPaymentMethodsDto {
  // No tenantId field: the tenant is always the authenticated one
  // (PaymentController.listMethods reads it from the request). No sibling
  // list DTO in this file (ListPaymentsDto, ListCashSessionsDto) carries one
  // either — this one was the exception, not the pattern.

  @ApiPropertyOptional({ description: 'Samo aktivni načini plaćanja', default: true })
  @IsOptional()
  @Type(() => Boolean)
  @IsBoolean()
  activeOnly?: boolean;
}

export class ListPaymentsDto {
  @ApiProperty({ description: 'ID lokacije' })
  @IsUUID()
  locationId!: string;

  @ApiPropertyOptional({ description: 'ID narudžbe' })
  @IsOptional()
  @IsUUID()
  orderId?: string;

  @ApiPropertyOptional({ description: 'Status plaćanja' })
  @IsOptional()
  @IsString()
  status?: string;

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

export class ListCashSessionsDto {
  @ApiProperty({ description: 'ID lokacije' })
  @IsUUID()
  locationId!: string;

  @ApiPropertyOptional({ description: 'ID tenanta (postavlja se automatski iz autentifikacije)' })
  @ApiPropertyOptional({ description: 'Status kase (open/closed/reconciled)' })
  @IsOptional()
  @IsString()
  status?: string;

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

export class ListCashMovementsDto {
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

/** POST /payments/:id/void. The acting employee comes from the principal, not the body. */
export class VoidPaymentDto {
  @ApiPropertyOptional({ description: 'Razlog storna (upisuje se u audit log)', maxLength: 200 })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}
