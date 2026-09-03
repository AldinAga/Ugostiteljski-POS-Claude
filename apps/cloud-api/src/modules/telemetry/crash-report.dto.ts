/**
 * Validation for POST /api/v1/telemetry/crash (docs/crash-reporting.md).
 *
 * PLAN.md B2/R2: "the four text caps are not enough — bound every field."
 * This is an unauthenticated route with no second gate (see
 * telemetry.controller.ts's header comment on why, citing sync.controller.ts
 * for decorator mechanics only), so this DTO — not a downstream service — is
 * the entire perimeter. Every field is bounded in length and, where the
 * shape is known, format. Nested objects (`error`, `context`,
 * `context.viewport`) are validated with `@ValidateNested()` + `@Type()` so
 * the global ValidationPipe's `forbidNonWhitelisted` rejects an unknown
 * property nested inside them too, not just at the top level — a flat
 * `@IsObject()` on `error`/`context` would NOT do this; class-validator only
 * recurses into whitelist/forbidNonWhitelisted checking for properties
 * that are themselves `@ValidateNested()` class instances.
 */
import { Type } from 'class-transformer';
import {
  Equals,
  IsBoolean,
  IsIn,
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { crashReportAppEnum } from '../../database/schema';
import { IsWithinOccurredAtSkew } from './occurred-at-skew.validator';

/** Matches crash_reports.fingerprint (varchar(8)) and crashFingerprint() in
 * the client reporters: 32-bit FNV-1a, lowercase, zero-padded hex. */
const FINGERPRINT_RE = /^[0-9a-f]{8}$/;

/** Bounded length AND charset — an app version string, not free text. Caps
 * at 50 to match crash_reports.app_version (varchar(50)). */
const APP_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,49}$/;

/** Error constructor names are identifiers, not free text: letters, digits,
 * `.`/`_`/`:`/`-`/space (covers "TypeError", "DOMException",
 * "MyApp.NetworkError"). Capped at 200 to match crash_reports.*_error_name. */
const ERROR_NAME_RE = /^[A-Za-z0-9_. :-]{1,200}$/;

export class CrashViewportDto {
  @ApiProperty({ description: 'Širina prozora u pikselima' })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(20_000)
  width!: number;

  @ApiProperty({ description: 'Visina prozora u pikselima' })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(20_000)
  height!: number;
}

export class CrashErrorDto {
  @ApiProperty({ description: 'Ime greške (npr. TypeError)' })
  @IsString()
  @Matches(ERROR_NAME_RE)
  name!: string;

  @ApiProperty({ description: 'Poruka greške (redigovano, do 1000 karaktera)' })
  @IsString()
  @MaxLength(1000)
  message!: string;

  @ApiPropertyOptional({ description: 'Stek trag (redigovano, do 4000 karaktera)' })
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  stack?: string;
}

export class CrashContextDto {
  @ApiProperty({ description: 'Šablonizovana ruta (bez query/fragment) — server ponovo templira' })
  @IsString()
  @MaxLength(2000)
  route!: string;

  @ApiPropertyOptional({ description: 'User agent (do 256 karaktera)' })
  @IsOptional()
  @IsString()
  @MaxLength(256)
  userAgent?: string;

  @ApiPropertyOptional({ type: CrashViewportDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => CrashViewportDto)
  viewport?: CrashViewportDto;

  @ApiPropertyOptional({ description: 'navigator.onLine u trenutku pada' })
  @IsOptional()
  @IsBoolean()
  online?: boolean;
}

export class CrashReportDto {
  @ApiProperty({ description: 'Verzija šeme — mora biti tačno 1', example: 1 })
  @Type(() => Number)
  @Equals(1)
  schemaVersion!: 1;

  @ApiProperty({
    description: 'Aplikacija koja je prijavila pad',
    enum: crashReportAppEnum.enumValues,
  })
  @IsIn(crashReportAppEnum.enumValues)
  app!: (typeof crashReportAppEnum.enumValues)[number];

  @ApiProperty({ description: 'Verzija build-a' })
  @IsString()
  @Matches(APP_VERSION_RE)
  appVersion!: string;

  @ApiProperty({ description: 'ISO-8601 vreme na klijentu (nepouzdan sat)' })
  @IsISO8601({ strict: true })
  @IsWithinOccurredAtSkew()
  occurredAt!: string;

  @ApiProperty({ type: CrashErrorDto })
  @ValidateNested()
  @Type(() => CrashErrorDto)
  error!: CrashErrorDto;

  @ApiPropertyOptional({ description: 'React component stack (redigovano, do 2000 karaktera)' })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  componentStack?: string;

  @ApiProperty({ type: CrashContextDto })
  @ValidateNested()
  @Type(() => CrashContextDto)
  context!: CrashContextDto;

  @ApiProperty({ description: 'Ključ za dedupe (FNV-1a, 8 hex karaktera)' })
  @IsString()
  @Matches(FINGERPRINT_RE)
  fingerprint!: string;
}
