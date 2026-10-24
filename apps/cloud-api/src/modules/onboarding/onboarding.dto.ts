import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  Max,
  Min,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

/**
 * Either a name (create) or an existing location id (adopt). Every field is optional here because
 * the either/or rule lives in FirstRunStepsService, which is also the only place that can check
 * an adopted id against the authenticated tenant.
 */
export class CreateLocationDto {
  @IsOptional()
  @IsString()
  @MaxLength(255)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  address?: string;

  @IsOptional()
  @IsUUID()
  useExistingLocationId?: string;
}

export class StationInputDto {
  @IsIn(['Kitchen', 'Beverages', 'Pastry'])
  code!: 'Kitchen' | 'Beverages' | 'Pastry';

  @IsString()
  @MinLength(1)
  @MaxLength(50)
  name!: string;
}

export class CreateStationsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @ValidateNested({ each: true })
  @Type(() => StationInputDto)
  stations!: StationInputDto[];
}

/**
 * Body of POST /onboarding/steps/owner_pin. Only the PIN: the employee is the authenticated
 * caller, so a body that names one is refused by the global whitelist rather than ignored. The
 * 4-6 digit rule is EmployeeService.setPin's, which answers with the coded PIN_FORMAT error.
 */
export class SetOwnerPinDto {
  @IsString()
  @IsNotEmpty()
  pin!: string;
}

export class LoadMenuDto {
  @IsIn(['empty', 'sample'], { message: 'Izaberite prazan meni ili primer menija.' })
  mode!: 'empty' | 'sample';
}

export class CreateTablesDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200)
  count?: number;
}

export const ONBOARDING_STEP_KEYS = [
  'location',
  'stations',
  'owner_pin',
  'menu',
  'tables',
  'connect',
] as const;

export type OnboardingStepKey = (typeof ONBOARDING_STEP_KEYS)[number];

export type OnboardingStepStatus = 'pending' | 'done' | 'skipped';

export interface OnboardingStepView {
  key: OnboardingStepKey;
  status: OnboardingStepStatus;
  completedAt: string | null;
}

export interface OnboardingProgress {
  steps: OnboardingStepView[];
  /** The `result_ref` of the `location` step; null until the location exists. */
  locationId: string | null;
  /** True when every step is done or skipped. */
  complete: boolean;
}

export function isOnboardingStepKey(value: string): value is OnboardingStepKey {
  // includes() on a fixed tuple, not `in`: '__proto__' and 'constructor' must not pass.
  return (ONBOARDING_STEP_KEYS as readonly string[]).includes(value);
}
