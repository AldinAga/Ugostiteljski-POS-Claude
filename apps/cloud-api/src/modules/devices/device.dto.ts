import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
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

  // Still accepted, and refused by the service: an older admin page sends it with a till or
  // kitchen-screen code, and should get USE_DEVICE_APPROVAL rather than a validation error.
  @ApiPropertyOptional({
    description: 'Retired: tills and kitchen screens are added by approval; any value is refused',
  })
  @IsOptional()
  @IsUUID()
  gatewayDeviceId?: string;

  @ApiPropertyOptional({ description: 'Retired with kitchen-screen codes; any value is refused' })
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

/** A terminal the gateway offline-paired: it has never had a grant, so the cloud learns it here. */
export class OfflinePairedDto {
  @ApiProperty({ enum: ['pos', 'kds'] })
  @IsIn(['pos', 'kds'])
  deviceType!: 'pos' | 'kds';

  // 150, not the 60 a new approval takes (ApproveTerminalRequestDto, the till's approve-local):
  // this is the backward-compatible heartbeat path. It also carries terminals named before the
  // 60 cap -- the gateway's rename route takes up to 200 and older gateway builds report up to
  // 150 -- and ONE entry failing validation answers 400 for the whole heartbeat (its LAN
  // addresses and revocations too), so a tighter cap here would break gateways, not names.
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name!: string;

  @ApiPropertyOptional({
    description:
      'The employee who approved this terminal on a till (from the employee assertion the gateway verified). Audited as the approver.',
  })
  @IsOptional()
  @IsUUID()
  approvedByEmployeeId?: string;
}

/** One terminal the gateway has seen, as reported on its heartbeat. */
export class HeartbeatTerminalDto {
  @ApiProperty()
  @IsUUID()
  id!: string;

  // The gateway's clock. The cloud only uses it to see that a report advanced; it is never
  // compared with cloud time (last_seen_at is set from the cloud's own clock).
  @ApiPropertyOptional({ nullable: true, type: String })
  @IsOptional()
  @IsISO8601()
  lastSeenAt?: string | null;

  @ApiPropertyOptional({ nullable: true, type: String })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  appVersion?: string | null;

  @ApiPropertyOptional({ type: OfflinePairedDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => OfflinePairedDto)
  offlinePaired?: OfflinePairedDto;
}

export class DeviceHeartbeatDto {
  @ApiProperty({
    description: 'Plaintext device credential issued once at pairing-code redemption',
  })
  @IsString()
  @IsNotEmpty()
  credential!: string;

  @ApiPropertyOptional({
    type: [String],
    description: 'site_gateway only: the http(s) addresses the gateway answers on inside the LAN',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4)
  @IsString({ each: true })
  @Matches(/^https?:\/\//i, { each: true })
  @MaxLength(200, { each: true })
  lanUrls?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(50)
  appVersion?: string;

  @ApiPropertyOptional({ type: [HeartbeatTerminalDto], description: 'site_gateway only' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => HeartbeatTerminalDto)
  terminals?: HeartbeatTerminalDto[];

  @ApiPropertyOptional({
    description:
      'site_gateway only: pre-v18 local terminal rows that carry no type. Shown as a count, never as named devices.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(500)
  legacyTerminalCount?: number;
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

  @ApiPropertyOptional({
    description: 'Gateway link codes located through an announcement: that announcement id',
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  announceId?: string;

  @ApiPropertyOptional({ description: 'The secret returned when that announcement was created' })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  announceSecret?: string;

  @ApiPropertyOptional({ description: 'Physical station/terminal identifier at the location' })
  @IsOptional()
  @IsString()
  stationId?: string;

  @ApiPropertyOptional({
    description:
      'Re-link guard: the restaurant (tenant) this installation already belongs to. A code issued ' +
      'for any other restaurant is refused and stays unclaimed. It can only make a redeem stricter.',
  })
  @IsOptional()
  @IsUUID()
  expectedTenantId?: string;
}

/**
 * One pairing request a site gateway relays for a till or kitchen screen waiting on its page. The
 * gateway is the one that drew the verification number and the expiry; the cloud stores the
 * request under the gateway's own tenant and location (never a body value) and caps the expiry
 * at 10 minutes from receipt, so a gateway cannot keep a request alive longer.
 */
export class SubmitTerminalRequestDto {
  @ApiProperty({ description: "The gateway's own id for the request" })
  @IsUUID()
  localRequestId!: string;

  @ApiProperty({ enum: ['pos', 'kds'] })
  @IsIn(['pos', 'kds'])
  deviceType!: 'pos' | 'kds';

  @ApiProperty()
  @IsString()
  @MaxLength(60)
  suggestedName!: string;

  @ApiProperty({ description: 'Six digits, shown on the device and to the owner' })
  @IsString()
  @Matches(/^\d{6}$/)
  verificationCode!: string;

  @ApiProperty()
  @IsISO8601()
  expiresAt!: string;
}

export class SubmitTerminalRequestsDto {
  // A gateway holds at most 5 pending requests; the ceiling leaves room without letting one call
  // write an unbounded batch.
  @ApiProperty({ type: [SubmitTerminalRequestDto] })
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => SubmitTerminalRequestDto)
  requests!: SubmitTerminalRequestDto[];
}

export class AcknowledgeTerminalDecisionsDto {
  @ApiProperty({
    type: [String],
    description: 'Local request ids whose decision the gateway stored',
  })
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID('all', { each: true })
  localRequestIds!: string[];
}

/** One approval the gateway could not apply. */
export class UnappliedTerminalDecisionDto {
  @ApiProperty({ description: 'Local request id of the approval' })
  @IsUUID()
  localRequestId!: string;

  @ApiProperty({
    enum: ['not_applied', 'lost'],
    description:
      'not_applied: the gateway never stored the terminal (decision unacknowledged). lost: it ' +
      'stored and acknowledged it, then lost the credential before the device collected it.',
  })
  @IsIn(['not_applied', 'lost'])
  reason!: 'not_applied' | 'lost';
}

export class ReportUnappliedTerminalDecisionsDto {
  // The same ceiling as an acknowledge: a gateway holds a handful of decisions at a time.
  @ApiProperty({ type: [UnappliedTerminalDecisionDto] })
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => UnappliedTerminalDecisionDto)
  reports!: UnappliedTerminalDecisionDto[];
}

export class WithdrawTerminalRequestDto {
  @ApiProperty({ description: 'Local request id a till approved while the cloud was unreachable' })
  @IsUUID()
  localRequestId!: string;
}

export class ApproveTerminalRequestDto {
  @ApiProperty({ description: 'Name the terminal gets, e.g. "Kasa šank"' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  name!: string;

  @ApiPropertyOptional({ description: 'Required for a kitchen screen: the station it shows' })
  @IsOptional()
  @IsUUID()
  kitchenStationId?: string;
}
