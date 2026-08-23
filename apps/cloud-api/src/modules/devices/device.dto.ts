import { IsIn, IsNotEmpty, IsOptional, IsString, IsUUID } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export const DEVICE_TYPES = [
  'pos',
  'kds',
  'site_gateway',
  'backoffice_terminal',
  'print_agent',
  'owner_mobile',
] as const;
export type DeviceType = (typeof DEVICE_TYPES)[number];

export class GeneratePairingCodeDto {
  @ApiProperty()
  @IsUUID()
  tenantId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  locationId?: string;

  @ApiProperty({ enum: DEVICE_TYPES })
  @IsIn(DEVICE_TYPES)
  deviceType!: DeviceType;
}

export class DeviceHeartbeatDto {
  @ApiProperty({
    description: 'Plaintext device credential issued once at pairing-code redemption',
  })
  @IsString()
  @IsNotEmpty()
  credential!: string;
}

export class RedeemPairingCodeDto {
  @ApiProperty({ description: 'Plaintext one-time pairing code' })
  @IsString()
  @IsNotEmpty()
  code!: string;

  @ApiProperty({ description: 'Human/operator-facing device name, e.g. "POS 1 - Bar"' })
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiPropertyOptional({ description: 'OS/runtime platform, e.g. "windows", "android"' })
  @IsOptional()
  @IsString()
  platform?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  appVersion?: string;

  @ApiPropertyOptional({ description: 'Physical station/terminal identifier at the location' })
  @IsOptional()
  @IsString()
  stationId?: string;
}
