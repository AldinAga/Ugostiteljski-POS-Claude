import {
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export const ORDER_STATUSES = [
  'draft',
  'open',
  'sent',
  'in_progress',
  'ready',
  'served',
  'closed',
  'voided',
  'cancelled',
] as const;

export class CreateOrderDto {
  // tenantId is set by the controller from authenticated context (request.tenantId)
  // NOT accepted from request body to prevent cross-tenant order creation
  // @ApiProperty({ description: 'ID tenanta' })
  // @IsUUID()
  // tenantId!: string;

  @ApiProperty({ description: 'ID lokacije' })
  @IsUUID()
  locationId!: string;

  @ApiPropertyOptional({ description: 'ID stola' })
  @IsOptional()
  @IsUUID()
  tableId?: string;

  @ApiPropertyOptional({ description: 'ID zone/prostorije' })
  @IsOptional()
  @IsUUID()
  areaId?: string;

  @ApiPropertyOptional({ description: 'ID zaposlenog (kasir)' })
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @ApiPropertyOptional({ description: 'Tip narudžbe', default: 'dine_in' })
  @IsOptional()
  @IsString()
  type?: string;

  @ApiPropertyOptional({ description: 'Broj gostiju', default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  guestCount?: number;

  @ApiPropertyOptional({ description: 'Valuta (ISO 4217)', default: 'RSD' })
  @IsOptional()
  @IsString()
  currency?: string;

  @ApiPropertyOptional({ description: 'Napomena' })
  @IsOptional()
  @IsString()
  note?: string;

  @ApiPropertyOptional({ description: 'Poslovni datum (YYYY-MM-DD)' })
  @IsOptional()
  @IsString()
  businessDate?: string;
}

export class ListOrdersDto {
  @ApiProperty({ description: 'ID lokacije' })
  @IsUUID()
  locationId!: string;

  @ApiPropertyOptional({ enum: ORDER_STATUSES })
  @IsOptional()
  @IsIn(ORDER_STATUSES)
  status?: string;

  @ApiPropertyOptional({ description: 'ID stola' })
  @IsOptional()
  @IsUUID()
  tableId?: string;

  @ApiPropertyOptional({ description: 'Poslovni datum (YYYY-MM-DD)' })
  @IsOptional()
  @IsString()
  businessDate?: string;

  @ApiPropertyOptional({ description: 'Broj redova po strani', default: 100, maximum: 500 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;

  @ApiPropertyOptional({ description: 'Pomeraj za paginaciju', default: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}

export class OrderModifierDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  modifierId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  groupId?: string;

  @ApiProperty({ description: 'Naziv modifikatora' })
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiPropertyOptional({ description: 'Promena cene u minor jedinicama', default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  priceDeltaMinor?: number;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  quantity?: number;
}

export class AddOrderItemDto {
  @ApiPropertyOptional({
    description:
      'Trajni ID stavke koji generiše klijent. Ponovljen zahtev sa istim ID-jem je bez efekta ' +
      '(odgovor sa izgubljenim odgovorom ne dodaje stavku dvaput). Bez ID-ja, server ga dodeljuje.',
  })
  @IsOptional()
  @IsUUID()
  id?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  productId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  variantId?: string;

  @ApiProperty({ description: 'Naziv stavke' })
  @IsString()
  @IsNotEmpty()
  productName!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  variantName?: string;

  @ApiProperty({ description: 'Količina (ceo broj > 0)' })
  @IsInt()
  @Min(1)
  quantity!: number;

  @ApiProperty({ description: 'Jedinična cena u minor jedinicama' })
  @IsInt()
  @Min(0)
  unitPriceMinor!: number;

  @ApiPropertyOptional({ description: 'Poreska stopa u baznim poenima (bps)' })
  @IsOptional()
  @IsInt()
  @Min(0)
  taxRateBps?: number;

  @ApiPropertyOptional({ description: 'Popust u minor jedinicama' })
  @IsOptional()
  @IsInt()
  @Min(0)
  discountMinor?: number;

  @ApiPropertyOptional({ description: 'Kuhinjska stanica' })
  @IsOptional()
  @IsString()
  kitchenStation?: string;

  @ApiPropertyOptional({ description: 'Napomena za kuhinju' })
  @IsOptional()
  @IsString()
  note?: string;

  @ApiPropertyOptional({ description: 'Broj sedišta (za sala podeljena mesta)' })
  @IsOptional()
  @IsInt()
  seatNumber?: number;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @IsInt()
  course?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  displayOrder?: number;

  @ApiPropertyOptional({ type: [OrderModifierDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OrderModifierDto)
  modifiers?: OrderModifierDto[];

  @ApiPropertyOptional({ description: 'ID zaposlenog koji dodaje stavku' })
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @ApiPropertyOptional({ description: 'Očekivana revizija narudžbe (optimističko zaključavanje)' })
  @IsOptional()
  @IsInt()
  expectedRevision?: number;
}

export class SendToKitchenDto {
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  itemIds?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @ApiPropertyOptional({ description: 'Očekivana revizija narudžbe (optimističko zaključavanje)' })
  @IsOptional()
  @IsInt()
  expectedRevision?: number;
}

export class ChangeOrderStatusDto {
  @ApiProperty({ enum: ORDER_STATUSES })
  @IsIn(ORDER_STATUSES)
  status!: string;

  // Accepted for old clients, ignored: the actor recorded is the authenticated employee.
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;

  @ApiPropertyOptional({ description: 'Očekivana revizija narudžbe (optimističko zaključavanje)' })
  @IsOptional()
  @IsInt()
  expectedRevision?: number;
}

export class VoidOrderItemDto {
  @ApiPropertyOptional({ description: 'Razlog poništavanja' })
  @IsOptional()
  @IsString()
  reason?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @ApiPropertyOptional({ description: 'Očekivana revizija narudžbe (optimističko zaključavanje)' })
  @IsOptional()
  @IsInt()
  expectedRevision?: number;
}

export class UpdateItemQuantityDto {
  @ApiProperty({ description: 'Nova količina (ceo broj > 0)' })
  @IsInt()
  @Min(1)
  quantity!: number;

  @ApiPropertyOptional({ description: 'Razlog; obavezan pri smanjenju količine poslate stavke' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @ApiPropertyOptional({ description: 'Ignoriše se: glumac je autentifikovani zaposleni' })
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @ApiPropertyOptional({ description: 'Očekivana revizija narudžbe (optimističko zaključavanje)' })
  @IsOptional()
  @IsInt()
  expectedRevision?: number;
}

export class CancelOrderDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @ApiPropertyOptional({ description: 'Razlog otkazivanja' })
  @IsOptional()
  @IsString()
  reason?: string;

  @ApiPropertyOptional({ description: 'Očekivana revizija narudžbe (optimističko zaključavanje)' })
  @IsOptional()
  @IsInt()
  expectedRevision?: number;
}

export class CloseOrderDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @ApiPropertyOptional({ description: 'Očekivana revizija narudžbe (optimističko zaključavanje)' })
  @IsOptional()
  @IsInt()
  expectedRevision?: number;
}

/** POST /orders/:id/force-close — manager override; the actor is the token, never the body. */
export class ForceCloseOrderDto {
  @ApiProperty({ description: 'Razlog prinudnog zatvaranja neplaćenog računa' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;

  @ApiPropertyOptional({ description: 'Očekivana revizija narudžbe (optimističko zaključavanje)' })
  @IsOptional()
  @IsInt()
  expectedRevision?: number;
}

export class SetTipDto {
  @ApiProperty({ description: 'Napojnica u minor jedinicama' })
  @IsInt()
  @Min(0)
  tipMinor!: number;

  @ApiPropertyOptional({ description: 'Očekivana revizija narudžbe (optimističko zaključavanje)' })
  @IsOptional()
  @IsInt()
  expectedRevision?: number;
}
