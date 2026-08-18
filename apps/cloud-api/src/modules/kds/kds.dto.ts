import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Statusi stavki koje KDS ekran prikazuje i kroz koje ih kuhinja „bump-uje"
 * (vidi kds.service.ts — KDS_ITEM_TRANSITIONS).
 */
export const KDS_ITEM_STATUSES = ['sent', 'preparing', 'ready'] as const;
export const KDS_BUMP_TARGETS = ['preparing', 'ready'] as const;

export class CreateKitchenStationDto {
  @ApiProperty({ description: 'ID lokacije kojoj stanica pripada' })
  @IsUUID()
  locationId!: string;

  @ApiProperty({ description: 'Jedinstveni kod stanice (koristi se za rutiranje stavki)' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  code!: string;

  @ApiProperty({ description: 'Naziv stanice (prikaz na ekranu)' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;

  @ApiPropertyOptional({ description: 'Redosled prikaza', default: 0 })
  @IsOptional()
  @IsInt()
  displayOrder?: number;

  @ApiPropertyOptional({ description: 'Podešavanja stanice (jsonb)' })
  @IsOptional()
  @IsObject()
  settings?: Record<string, unknown>;

  @ApiPropertyOptional({ description: 'Aktivna stanica', default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateKitchenStationDto {
  @ApiPropertyOptional({ description: 'Naziv stanice' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name?: string;

  @ApiPropertyOptional({ description: 'Redosled prikaza' })
  @IsOptional()
  @IsInt()
  displayOrder?: number;

  @ApiPropertyOptional({ description: 'Podešavanja stanice (jsonb)' })
  @IsOptional()
  @IsObject()
  settings?: Record<string, unknown>;

  @ApiPropertyOptional({ description: 'Aktivna stanica' })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class ListStationsQueryDto {
  @ApiProperty({ description: 'ID lokacije' })
  @IsUUID()
  locationId!: string;

  @ApiPropertyOptional({ description: 'Uključi i neaktivne stanice', default: false })
  @IsOptional()
  @IsBoolean()
  includeInactive?: boolean;
}

export class BoardQueryDto {
  @ApiProperty({ description: 'ID lokacije' })
  @IsUUID()
  locationId!: string;

  @ApiProperty({ description: 'ID stanice' })
  @IsUUID()
  stationId!: string;

  @ApiPropertyOptional({ description: 'Poslovni datum (YYYY-MM-DD); default = danas' })
  @IsOptional()
  @IsString()
  businessDate?: string;
}

export class ExpoQueryDto {
  @ApiProperty({ description: 'ID lokacije' })
  @IsUUID()
  locationId!: string;

  @ApiPropertyOptional({ description: 'Poslovni datum (YYYY-MM-DD); default = danas' })
  @IsOptional()
  @IsString()
  businessDate?: string;

  @ApiPropertyOptional({ description: 'Ograniči na jednu narudžbu' })
  @IsOptional()
  @IsUUID()
  orderId?: string;
}

export class BumpItemDto {
  @ApiProperty({ description: 'ID narudžbe kojoj stavka pripada' })
  @IsUUID()
  orderId!: string;

  @ApiProperty({ enum: KDS_BUMP_TARGETS, description: 'Ciljni status stavke' })
  @IsIn(KDS_BUMP_TARGETS)
  toStatus!: 'preparing' | 'ready';

  @ApiPropertyOptional({ description: 'ID zaposlenog koji bump-uje' })
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @ApiPropertyOptional({ description: 'Očekivana revizija narudžbe (optimističko zaključavanje)' })
  @IsOptional()
  @IsInt()
  @Min(1)
  expectedRevision?: number;
}

export class RecallItemDto {
  @ApiProperty({ description: 'ID narudžbe kojoj stavka pripada' })
  @IsUUID()
  orderId!: string;

  @ApiPropertyOptional({ description: 'ID zaposlenog koji recall-uje stavku' })
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @ApiPropertyOptional({ description: 'Razlog recall-a (npr. pogrešan bump)' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;

  @ApiPropertyOptional({ description: 'Očekivana revizija narudžbe (optimističko zaključavanje)' })
  @IsOptional()
  @IsInt()
  @Min(1)
  expectedRevision?: number;
}

export class ListItemsDto {
  @ApiProperty({ description: 'ID lokacije' })
  @IsUUID()
  locationId!: string;

  @ApiPropertyOptional({ enum: KDS_ITEM_STATUSES })
  @IsOptional()
  @IsIn(KDS_ITEM_STATUSES)
  status?: string;

  @ApiPropertyOptional({ description: 'Kuhinjska stanica (vrednost order_items.kitchen_station)' })
  @IsOptional()
  @IsString()
  kitchenStation?: string;

  @ApiPropertyOptional({ description: 'ID narudžbe' })
  @IsOptional()
  @IsUUID()
  orderId?: string;

  @ApiPropertyOptional({ description: 'Broj redova po strani', default: 200, maximum: 1000 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  limit?: number;

  @ApiPropertyOptional({ description: 'Pomeraj za paginaciju', default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  offset?: number;
}
