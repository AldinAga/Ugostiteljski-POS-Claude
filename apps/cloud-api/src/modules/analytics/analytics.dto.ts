import { IsIn, IsOptional, IsString, IsUUID, Matches } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

const BUSINESS_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Zajednički filteri za sve analitičke izveštaje: lokacija (obavezna) i
 * opseg poslovnih datuma (businessDate, 'YYYY-MM-DD', uključivo na obe strane).
 *
 * Namerno grupišemo po `businessDate` (a ne po `openedAt`/`capturedAt`) jer
 * to je datum u vremenskoj zoni lokacije kojim se posao stvarno zatvara
 * (vidi orders.businessDate).
 */
export class AnalyticsRangeDto {
  @ApiProperty({ description: 'ID lokacije' })
  @IsUUID()
  locationId!: string;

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
}

export const ANALYTICS_EXPORT_REPORTS = ['daily', 'by-item', 'by-employee'] as const;
export type AnalyticsExportReport = (typeof ANALYTICS_EXPORT_REPORTS)[number];

export class AnalyticsExportDto extends AnalyticsRangeDto {
  @ApiProperty({ enum: ANALYTICS_EXPORT_REPORTS })
  @IsIn(ANALYTICS_EXPORT_REPORTS)
  report!: AnalyticsExportReport;
}
