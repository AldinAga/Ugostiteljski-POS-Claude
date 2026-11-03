import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, IsUUID, MaxLength } from 'class-validator';

export class ClaimGatewayDto {
  @ApiProperty({
    description: 'The code the gateway shows on its screen (any case, separators ok)',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  code!: string;

  @ApiProperty({ description: "Location of the caller's restaurant the gateway belongs to" })
  @IsUUID()
  locationId!: string;
}

export class GatewayClaimStatusDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  announceId!: string;

  @ApiProperty({ description: 'The secret returned when the gateway announced itself' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  secret!: string;
}
