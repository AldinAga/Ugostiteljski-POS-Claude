import { IsIn, IsNotEmpty, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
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
  // Never the scope: the controller overwrites it with the authenticated tenant. Still accepted
  // (and optional) so callers that already send it keep working.
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  locationId?: string;

  @ApiProperty({ enum: DEVICE_TYPES })
  @IsIn(DEVICE_TYPES)
  deviceType!: DeviceType;

  @ApiPropertyOptional({
    description:
      'Required for pos and kds: the site_gateway of this location that will vouch for the terminal',
  })
  @IsOptional()
  @IsUUID()
  gatewayDeviceId?: string;

  @ApiPropertyOptional({ description: 'kds only: the kitchen station the screen will show' })
  @IsOptional()
  @IsUUID()
  kitchenStationId?: string;

  @ApiPropertyOptional({
    description: 'Operator-facing name given to the device that redeems the code',
  })
  @IsOptional()
  @IsString()
  @MaxLength(150)
  displayName?: string;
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
