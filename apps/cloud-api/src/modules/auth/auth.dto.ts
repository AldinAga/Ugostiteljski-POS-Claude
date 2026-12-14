import {
  IsBoolean,
  IsEmail,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

// ---------------------------------------------------------------------------
// Auth (placeholders)
// ---------------------------------------------------------------------------

export class RegisterDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  email!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  password!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  tenantId?: string;
}

export class LoginDto {
  // Optional: without it the restaurant is resolved from the credentials (see
  // AuthController.login). A client that already knows the restaurant (a paired terminal, the
  // choice step after a 409) sends it and gets the tenant-scoped login unchanged.
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  email!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  password!: string;

  // Only required when TurnstileService reports the widget as enabled (site key + secret
  // key both configured, kill switch absent) -- see AuthController.login.
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  turnstileToken?: string;
}

// ---------------------------------------------------------------------------
// Employee
// ---------------------------------------------------------------------------

export class CreateEmployeeDto {
  @ApiProperty()
  @IsUUID()
  tenantId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  locationId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  email?: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  firstName!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  lastName!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  phone?: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  employeeCode!: string;

  @ApiProperty({ description: 'PIN za prijavu na POS terminalu' })
  @IsString()
  @IsNotEmpty()
  pin!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  userId?: string;
}

/**
 * Body of PUT /employees/:id/pin. Only the PIN: the tenant comes from the authenticated request and
 * the employee from the URL. The 4-6 digit rule is enforced by EmployeeService.setPin, which
 * answers with the coded PIN_FORMAT error the UI switches on, so it is not duplicated here.
 */
export class SetEmployeePinDto {
  @ApiProperty({ description: 'Novi PIN, 4 do 6 cifara' })
  @IsString()
  @IsNotEmpty()
  pin!: string;
}

export class UpdateEmployeeDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  email?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  firstName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  lastName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  phone?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  locationId?: string;
}

export class AssignRoleDto {
  @ApiProperty()
  @IsUUID()
  roleId!: string;
}

/**
 * POST /employees/verify-pin. On a paired till the body is the PIN alone; `tenantId` and
 * `employeeCode` exist only for the legacy path (LEGACY_PIN_LOGIN_ENABLED) and are IGNORED on a
 * terminal, whose tenant comes from the gateway's stored rows. They are declared (optional)
 * rather than forbidden so an older client that still sends them is not answered with a 400. The
 * legacy path needs both; the controller checks that per path.
 */
export class VerifyPinDto {
  @ApiPropertyOptional({ description: 'Legacy path only; ignored on a paired terminal' })
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  @ApiPropertyOptional({ description: 'Legacy path only; ignored on a paired terminal' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  employeeCode?: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  pin!: string;
}

/**
 * POST /employees/verify-manager-pin (kitchen screen). The tenant is never part of it; a stray
 * `tenantId` from an older client is accepted and ignored for the same reason as above.
 */
export class VerifyManagerPinDto {
  @ApiPropertyOptional({ description: 'Ignored: the tenant comes from the terminal' })
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  pin!: string;
}

/** POST /auth/approval-assertion: a supervisor's PIN for ONE fiscal document (the one stornoed). */
export class ApprovalAssertionDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  pin!: string;

  @ApiProperty({ description: 'Gateway id of the fiscal document the storno is for' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  documentId!: string;
}

// ---------------------------------------------------------------------------
// Role
// ---------------------------------------------------------------------------

export class CreateRoleDto {
  @ApiProperty()
  @IsUUID()
  tenantId!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  isSystem?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  permissions?: Record<string, unknown>;
}

export class UpdateRoleDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  permissions?: Record<string, unknown>;
}

export class AssignPermissionDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  permissionKey!: string;
}

/**
 * Tenant discovery for apps that cannot know the tenant up front (owner-mobile).
 * Same credential fields as LoginDto minus tenantId.
 */
export class DiscoverTenantsDto {
  @ApiProperty({ example: 'vlasnik@restoran.rs' })
  @IsEmail()
  @MaxLength(255)
  email!: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  password!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  turnstileToken?: string;
}
