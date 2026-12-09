import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Max,
  registerDecorator,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { isIP } from 'node:net';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

const SEVERITIES = ['info', 'warning', 'high', 'critical'] as const;
const CHANNELS = ['in_app', 'push', 'email'] as const;
const PLATFORMS = ['android', 'ios', 'web'] as const;

// ---------------------------------------------------------------------------
// Notification rules (EPIC-621)
// ---------------------------------------------------------------------------

export class UpdateNotificationRuleDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsIn(SEVERITIES)
  severity?: (typeof SEVERITIES)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsArray()
  @IsIn(CHANNELS, { each: true })
  channels?: Array<(typeof CHANNELS)[number]>;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  cooldownSeconds?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  conditions?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Notification preferences (EPIC-623 / §26)
// ---------------------------------------------------------------------------

export class SetNotificationPreferenceDto {
  @ApiProperty({ description: "Event type or '*' for a catch-all default" })
  @IsString()
  @IsNotEmpty()
  eventType!: string;

  @ApiProperty()
  @IsIn(CHANNELS)
  channel!: (typeof CHANNELS)[number];

  @ApiProperty()
  @IsBoolean()
  enabled!: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsIn(SEVERITIES)
  minSeverity?: (typeof SEVERITIES)[number];
}

// ---------------------------------------------------------------------------
// Outbound webhook endpoints — where cloud-api POSTs signed business events
// for a tenant that wants to receive them (see notification-dispatch.service.ts
// deliverWebhook()). Only ONE enabled endpoint per tenant is actually read at
// dispatch time (deliverWebhook's `.limit(1)`), so a tenant with several rows
// enabled has one used and the rest silently ignored — the UI surfaces that,
// this DTO layer does not enforce it, matching how the table itself has no
// uniqueness constraint on (tenant_id, enabled).
// ---------------------------------------------------------------------------

/**
 * SSRF guard at write time: https only, a real hostname with a TLD, and no IP
 * literal in loopback / RFC1918 / link-local (incl. 169.254.169.254) / CGNAT /
 * IPv6 loopback, ULA, link-local. The worker re-checks after DNS resolution
 * (http-webhook.provider.ts); this layer only stops obviously internal input.
 */
export function isPublicWebhookUrl(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.replace(/^[|]$/g, '').toLowerCase();
  const kind = isIP(host);
  if (kind === 4) {
    const [a, b] = host.split('.').map(Number) as [number, number];
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0)) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (kind === 6) {
    if (host === '::' || host === '::1' || host.startsWith('::ffff:')) return false;
    const first = parseInt(host.split(':')[0] || '0', 16);
    return !(
      (first & 0xfe00) === 0xfc00 ||
      (first & 0xffc0) === 0xfe80 ||
      (first & 0xff00) === 0xff00
    );
  }
  return (
    host.includes('.') &&
    !host.endsWith('.localhost') &&
    !host.endsWith('.internal') &&
    !host.endsWith('.local')
  );
}

function IsPublicWebhookUrl() {
  return (object: object, propertyName: string) =>
    registerDecorator({
      name: 'isPublicWebhookUrl',
      target: object.constructor,
      propertyName,
      validator: {
        validate: (value: unknown) => isPublicWebhookUrl(value),
        defaultMessage: () =>
          'url must be a public https URL (no localhost, private, link-local or internal hosts)',
      },
    });
}

export class CreateWebhookEndpointDto {
  @ApiProperty({ description: 'Endpoint that receives the signed POST' })
  // https + public host only (SSRF): see isPublicWebhookUrl. No local-dev exception.
  // require_protocol: true is what actually rejects a bare non-URL string
  // like "not-a-url" -- isURL() treats a protocol-less hostname as valid by
  // default, which would accept garbage input here.
  @IsUrl({ require_tld: false, require_protocol: true })
  @IsPublicWebhookUrl()
  url!: string;

  @ApiPropertyOptional({ description: 'Operator-facing label to tell endpoints apart' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  description?: string;
}

export class UpdateWebhookEndpointDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: true })
  @IsPublicWebhookUrl()
  url?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  description?: string;

  @ApiPropertyOptional({
    description:
      'Issue a new signing secret, invalidating the old one immediately. The new value is returned exactly once, in this response.',
  })
  @IsOptional()
  @IsBoolean()
  regenerateSecret?: boolean;
}

// ---------------------------------------------------------------------------
// Push tokens (§49)
// ---------------------------------------------------------------------------

export class RegisterPushTokenDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  token!: string;

  @ApiProperty()
  @IsIn(PLATFORMS)
  platform!: (typeof PLATFORMS)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  deviceId?: string;
}

// ---------------------------------------------------------------------------
// Listing notifications (EPIC-620)
// ---------------------------------------------------------------------------

export class ListNotificationsQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsIn(['active', 'recovered'])
  status?: 'active' | 'recovered';

  @ApiPropertyOptional()
  @IsOptional()
  @IsIn(SEVERITIES)
  minSeverity?: (typeof SEVERITIES)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  locationId?: string;

  @ApiPropertyOptional({ description: 'Broj stranice (1-based)', default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ description: 'Broj redova po strani', default: 50, maximum: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  pageSize?: number;
}
