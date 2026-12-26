import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  registerDecorator,
  ValidationOptions,
  ValidationArguments,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';

const BUSINESS_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_INCLUSIVE_DAYS = 92;

/**
 * Parses a `YYYY-MM-DD` string as a real Gregorian calendar date — rejects
 * shapes that pass `BUSINESS_DATE_RE` but aren't real dates (e.g.
 * `2026-02-30`, which JS rolls over to March 2, and `2026-99-99`, which
 * produces `Invalid Date`). The `Number.isNaN` guard must run before
 * `.toISOString()` — calling it on an `Invalid Date` throws.
 */
export function isRealCalendarDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function inclusiveDaySpan(from: string, to: string): number {
  const fromMs = new Date(`${from}T00:00:00Z`).getTime();
  const toMs = new Date(`${to}T00:00:00Z`).getTime();
  return Math.round((toMs - fromMs) / 86_400_000) + 1;
}

/**
 * Property-level decorator attached to `to` (the second of the pair to be
 * declared): re-validates both `from` and `to` as real calendar dates,
 * checks `from <= to`, and enforces the 92-inclusive-day span cap. Used by
 * `CashAnalyticsRangeDto`/`KdsAnalyticsRangeDto`, where `from`/`to` are
 * already required (plain `@IsString()`, no `@IsOptional()`) — this
 * decorator only covers the checks the shape-only `@Matches()` regex can't:
 * real-date validity, ordering, and span.
 */
function ValidRequiredRange(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'validRequiredRange',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(_to: unknown, args: ValidationArguments) {
          const obj = args.object as { from?: unknown; to?: unknown };
          return validateRequiredRange(obj.from, obj.to) === null;
        },
        defaultMessage(args: ValidationArguments) {
          const obj = args.object as { from?: unknown; to?: unknown };
          return validateRequiredRange(obj.from, obj.to) ?? 'nevažeći opseg datuma';
        },
      },
    });
  };
}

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

/** Margin from the immutable COGS snapshot: the common filters plus how to group the rows. */
export class CogsMarginQueryDto extends AnalyticsRangeDto {
  @ApiProperty({ enum: ['product', 'cash-session', 'location', 'period'] })
  @IsIn(['product', 'cash-session', 'location', 'period'])
  groupBy!: 'product' | 'cash-session' | 'location' | 'period';
}

/**
 * Zajednička validacija opsega datuma za izveštaje kojima je opseg OBAVEZAN
 * (cash/KDS, za razliku od postojećih sales izveštaja gde je opcion): oba
 * datuma prisutna, oba realni kalendarski datumi, `from <= to`, i opseg ne
 * prelazi 92 uključiva dana (91 dan razlike).
 */
function validateRequiredRange(from: unknown, to: unknown): string | null {
  if (typeof from !== 'string' || from.length === 0) return 'from je obavezan';
  if (typeof to !== 'string' || to.length === 0) return 'to je obavezan';
  if (!BUSINESS_DATE_RE.test(from) || !isRealCalendarDate(from)) {
    return 'from mora biti realan kalendarski datum u formatu YYYY-MM-DD';
  }
  if (!BUSINESS_DATE_RE.test(to) || !isRealCalendarDate(to)) {
    return 'to mora biti realan kalendarski datum u formatu YYYY-MM-DD';
  }
  if (from > to) return 'from mora biti pre ili jednako to';
  if (inclusiveDaySpan(from, to) > MAX_RANGE_INCLUSIVE_DAYS) {
    return `opseg ne sme biti duži od ${MAX_RANGE_INCLUSIVE_DAYS} uključivih dana`;
  }
  return null;
}

/**
 * Sibling DTO za cash rekonsilijaciju izveštaje — NE nasleđuje
 * `AnalyticsRangeDto` jer njegov Swagger opis dokumentuje `orders.businessDate`
 * semantiku specifičnu za sales izveštaje; cash izveštaji izveštavaju po
 * "datumu zatvaranja" (`closedAt` u vremenskoj zoni lokacije), različitom
 * konceptu (vidi analytics.service.ts). `from`/`to` su OBAVEZNI (za razliku
 * od sales izveštaja) i opseg je ograničen na 92 uključiva dana.
 */
export class CashAnalyticsRangeDto {
  @ApiProperty({ description: 'ID lokacije' })
  @IsUUID()
  locationId!: string;

  @ApiProperty({
    description:
      'Početni datum zatvaranja sesije (YYYY-MM-DD, u vremenskoj zoni lokacije), uključivo — obavezan',
  })
  @IsString()
  @Matches(BUSINESS_DATE_RE, { message: 'from mora biti u formatu YYYY-MM-DD' })
  from!: string;

  @ApiProperty({
    description:
      'Krajnji datum zatvaranja sesije (YYYY-MM-DD, u vremenskoj zoni lokacije), uključivo — obavezan',
  })
  @IsString()
  @Matches(BUSINESS_DATE_RE, { message: 'to mora biti u formatu YYYY-MM-DD' })
  @ValidRequiredRange()
  to!: string;

  @ApiPropertyOptional({
    description:
      'Filtrira po zaposlenom koji je otvorio sesiju ILI po zaposlenom sa poslednjim close_count pokretom (best-effort "ko je zatvorio")',
  })
  @IsOptional()
  @IsUUID()
  employeeId?: string;
}

/**
 * Sibling DTO za KDS performanse/SLA breach izveštaje — datumska semantika
 * je `orders.businessDate` (ista osa kao sales izveštaji), ali `from`/`to`
 * su OBAVEZNI, za razliku od sales izveštaja.
 */
export class KdsAnalyticsRangeDto {
  @ApiProperty({ description: 'ID lokacije' })
  @IsUUID()
  locationId!: string;

  @ApiProperty({ description: 'Početni poslovni datum (YYYY-MM-DD), uključivo — obavezan' })
  @IsString()
  @Matches(BUSINESS_DATE_RE, { message: 'from mora biti u formatu YYYY-MM-DD' })
  from!: string;

  @ApiProperty({ description: 'Krajnji poslovni datum (YYYY-MM-DD), uključivo — obavezan' })
  @IsString()
  @Matches(BUSINESS_DATE_RE, { message: 'to mora biti u formatu YYYY-MM-DD' })
  @ValidRequiredRange()
  to!: string;

  @ApiPropertyOptional({ description: 'Filtrira na jednu kuhinjsku stanicu — izostavi za sve' })
  @IsOptional()
  @IsUUID()
  stationId?: string;
}

/** Query DTO za `/analytics/filters/kds-stations` — validira `locationId` kao UUID. */
export class AnalyticsKdsStationOptionsDto {
  @ApiProperty({ description: 'ID lokacije' })
  @IsUUID()
  locationId!: string;
}

export const ANALYTICS_EXPORT_REPORTS = [
  'daily',
  'by-item',
  'by-employee',
  'cash-sessions',
  'cash-trend',
  'kds-performance',
  'kds-sla-breach',
] as const;
export type AnalyticsExportReport = (typeof ANALYTICS_EXPORT_REPORTS)[number];

const NEW_REPORT_KEYS: ReadonlySet<AnalyticsExportReport> = new Set([
  'cash-sessions',
  'cash-trend',
  'kds-performance',
  'kds-sla-breach',
]);

/**
 * Class-level provera (attached to `report`, uvek prisutno svojstvo):
 * za tri postojeća sales ključa vraća `true` odmah (nepromenjeno, opciono
 * `from`/`to` ponašanje ostaje netaknuto) — za četiri nova ključa zahteva
 * validan, ograničen opseg. NIJE implementirano kao `@ValidateIf` na
 * `from`/`to` jer `@IsOptional()` na tim svojstvima preskače SVE validatore
 * kada je vrednost odsutna, što bi tiho propustilo nedostajući `from`/`to`
 * za nove izveštaje (potvrđeno protiv instalirane verzije class-validatora).
 */
function RequiredRangeForNewReports(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'requiredRangeForNewReports',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(report: any, args: ValidationArguments) {
          if (!NEW_REPORT_KEYS.has(report)) return true;
          const obj = args.object as AnalyticsExportDto;
          return validateRequiredRange(obj.from, obj.to) === null;
        },
        defaultMessage(args: ValidationArguments) {
          const obj = args.object as AnalyticsExportDto;
          return (
            validateRequiredRange(obj.from, obj.to) ??
            'from/to su obavezni i ograničeni na 92 uključiva dana za ovaj izveštaj'
          );
        },
      },
    });
  };
}

export const ANALYTICS_EXPORT_FORMATS = ['csv', 'xlsx'] as const;
export type AnalyticsExportFormat = (typeof ANALYTICS_EXPORT_FORMATS)[number];

export class AnalyticsExportDto extends AnalyticsRangeDto {
  @ApiProperty({ enum: ANALYTICS_EXPORT_REPORTS })
  @IsIn(ANALYTICS_EXPORT_REPORTS)
  @RequiredRangeForNewReports()
  report!: AnalyticsExportReport;

  @ApiPropertyOptional({
    enum: ANALYTICS_EXPORT_FORMATS,
    description: 'Format izvoza — podrazumevano csv',
  })
  @IsOptional()
  @IsIn(ANALYTICS_EXPORT_FORMATS)
  format?: AnalyticsExportFormat;

  @ApiPropertyOptional({
    description: 'Samo za report=cash-sessions/cash-trend: filtrira po zaposlenom',
  })
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @ApiPropertyOptional({
    description: 'Samo za report=kds-performance/kds-sla-breach: filtrira po stanici',
  })
  @IsOptional()
  @IsUUID()
  stationId?: string;
}

function IsRealDate(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isRealDate',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate: (v: unknown) =>
          v === undefined || (typeof v === 'string' && isRealCalendarDate(v)),
        defaultMessage: () => `${propertyName} mora biti realan kalendarski datum (YYYY-MM-DD)`,
      },
    });
  };
}

const FISCAL_INVOICE_TYPES = ['Normal', 'Copy', 'Advance', 'Training', 'Proforma'] as const;

/**
 * GET /analytics/fiscal/documents. `locationId` je filter, ne autorizacija: servis ga proverava
 * naspram tenanta iz tokena. Datumi su kalendarski dani u vremenskoj zoni lokacije.
 */
export class FiscalDocumentsQueryDto {
  @ApiProperty({ description: 'ID lokacije' })
  @IsUUID()
  locationId!: string;

  @ApiPropertyOptional({ description: 'Početni dan (YYYY-MM-DD), uključivo' })
  @IsOptional()
  @IsString()
  @Matches(BUSINESS_DATE_RE, { message: 'from mora biti u formatu YYYY-MM-DD' })
  @IsRealDate()
  from?: string;

  @ApiPropertyOptional({ description: 'Krajnji dan (YYYY-MM-DD), uključivo' })
  @IsOptional()
  @IsString()
  @Matches(BUSINESS_DATE_RE, { message: 'to mora biti u formatu YYYY-MM-DD' })
  @IsRealDate()
  to?: string;

  @ApiPropertyOptional({ enum: FISCAL_INVOICE_TYPES })
  @IsOptional()
  @IsIn(FISCAL_INVOICE_TYPES)
  type?: string;

  @ApiPropertyOptional({ enum: ['Sale', 'Refund'] })
  @IsOptional()
  @IsIn(['Sale', 'Refund'])
  transactionType?: string;

  @ApiPropertyOptional({ enum: ['succeeded', 'failed_terminal'] })
  @IsOptional()
  @IsIn(['succeeded', 'failed_terminal'])
  status?: string;

  @ApiPropertyOptional({ description: 'nextCursor iz prethodnog odgovora' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;

  @ApiPropertyOptional({ description: '1-200, podrazumevano 50' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

/** GET /analytics/fiscal/summary: opseg je obavezan i ograničen kao kod cash/KDS izveštaja. */
export class FiscalSummaryQueryDto {
  @ApiProperty({ description: 'ID lokacije' })
  @IsUUID()
  locationId!: string;

  @ApiProperty({ description: 'Početni dan (YYYY-MM-DD), uključivo' })
  @IsString()
  @Matches(BUSINESS_DATE_RE, { message: 'from mora biti u formatu YYYY-MM-DD' })
  from!: string;

  @ApiProperty({ description: 'Krajnji dan (YYYY-MM-DD), uključivo' })
  @IsString()
  @Matches(BUSINESS_DATE_RE, { message: 'to mora biti u formatu YYYY-MM-DD' })
  @ValidRequiredRange()
  to!: string;
}
