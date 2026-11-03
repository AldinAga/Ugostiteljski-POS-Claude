import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  Length,
  MaxLength,
} from 'class-validator';

export class LocateDto {
  // Length is deliberately not validated here: a code of the wrong shape must get the same
  // not_found as an unknown one (a 400 would tell a prober which inputs are well formed).
  @ApiProperty()
  @IsString()
  @MaxLength(200)
  code!: string;
}

export class AnnounceGatewayDto {
  @ApiProperty()
  @IsString()
  @Length(16, 64)
  announceId!: string;

  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(4)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  lanUrls!: string[];

  @ApiProperty()
  @IsString()
  @Length(1, 100)
  hostname!: string;

  @ApiPropertyOptional({
    description:
      'Required when this announceId was announced before. An id announced before migration 0042 has no secret and is refused (409): such a gateway must announce under a NEW announceId.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  secret?: string;

  @ApiPropertyOptional({
    description:
      'Ask for a claim code the owner can type in admin to link this gateway. The plain code is returned once, in the response of the call that mints it.',
  })
  @IsOptional()
  @IsBoolean()
  wantClaimCode?: boolean;
}

export class SelectCandidateDto {
  @ApiProperty()
  @IsString()
  @MaxLength(200)
  code!: string;

  @ApiProperty()
  @IsString()
  @Length(16, 64)
  announceId!: string;
}

export class WhereDto {
  @ApiProperty()
  @IsString()
  @MaxLength(200)
  locatorToken!: string;
}
