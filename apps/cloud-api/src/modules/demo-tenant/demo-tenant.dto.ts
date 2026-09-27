import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class CreateDemoTenantDto {
  @ApiPropertyOptional({
    description: 'Naziv demo restorana; podrazumevano „Demo Restoran & Bar"',
  })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;
}
