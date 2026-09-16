import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, IsUUID } from 'class-validator';

export class UpsertDeliverySettingsDto {
  @ApiPropertyOptional()
  @IsUUID()
  locationId!: string;

  @ApiPropertyOptional({ enum: ['wolt', 'glovo'] })
  @IsIn(['wolt', 'glovo'])
  platform!: 'wolt' | 'glovo';

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  externalVenueId?: string;

  /** Undefined = leave the stored key unchanged. Empty string = clear it. Any other
   *  non-empty string = encrypt and replace it. Never returned back to the client. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  apiKey?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  webhookSecret?: string;
}
