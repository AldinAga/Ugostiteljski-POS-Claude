import { IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Min } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

const BUSINESS_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * "Restaurant" ovde je owner-mobile terminologija za ono što je u cloud-api
 * modelu `location` (tenant može imati više lokacija). Status filter prati
 * `Restaurant.status`/`RestaurantListItem.status` iz owner-mobile tipova
 * (`active` | `inactive` | `suspended`), ali lokacija u šemi ima samo
 * `isActive: boolean` — vidi napomenu u OwnerService.mapStatus zašto
 * `suspended` nikad realno ne pogađa nijedan red.
 */
export const RESTAURANT_STATUSES = ['active', 'inactive', 'suspended'] as const;
export type RestaurantStatusFilter = (typeof RESTAURANT_STATUSES)[number];

export class RestaurantListQueryDto {
  @ApiPropertyOptional({ description: 'Broj stranice (1-based, podrazumevano 1)' })
  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ description: 'Broj stavki po stranici (podrazumevano 20, max 100)' })
  @IsOptional()
  @IsInt()
  @Min(1)
  pageSize?: number;

  @ApiPropertyOptional({ enum: RESTAURANT_STATUSES })
  @IsOptional()
  @IsIn(RESTAURANT_STATUSES)
  status?: RestaurantStatusFilter;

  @ApiPropertyOptional({ description: 'Pretraga po nazivu ili adresi lokacije' })
  @IsOptional()
  @IsString()
  search?: string;
}

export class OwnerRevenueQueryDto {
  @ApiPropertyOptional({ description: 'Početni poslovni datum (YYYY-MM-DD), uključivo' })
  @IsOptional()
  @IsString()
  @Matches(BUSINESS_DATE_RE, { message: 'from mora biti u formatu YYYY-MM-DD' })
  from?: string;

  @ApiPropertyOptional({ description: 'Krajnji poslovni datum (YYYY-MM-DD), uključivo' })
  @IsOptional()
  @IsString()
  @Matches(BUSINESS_DATE_RE, { message: 'to mora biti u formatu YYYY-MM-DD' })
  to?: string;

  @ApiPropertyOptional({
    description: 'ID lokacije (restorana). Ako izostavljen, agregira sve lokacije tenant-a.',
  })
  @IsOptional()
  @IsUUID()
  restaurantId?: string;
}

export class OwnerLiveQueryDto {
  @ApiPropertyOptional({ description: 'Ograniči na jednu lokaciju tenant-a' })
  @IsOptional()
  @IsUUID()
  locationId?: string;
}
