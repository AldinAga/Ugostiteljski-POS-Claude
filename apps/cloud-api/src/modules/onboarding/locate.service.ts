import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { isWellFormedCode, normalizeCode } from '@pos/contracts';
import { and, desc, eq, gt, isNull, lt } from 'drizzle-orm';
import * as schema from '../../database/schema';

/** Injection token for the clock, so tests can move time instead of sleeping. */
export const LOCATE_CLOCK = 'LOCATE_CLOCK';

const ANNOUNCEMENT_WINDOW_MS = 10 * 60 * 1000;
/** Rows older than this are noise; pruned per public IP on each announce so the table stays small. */
const ANNOUNCEMENT_RETENTION_MS = 60 * 60 * 1000;
const STALE_AFTER_MS = 2 * 60 * 1000;
const MAX_CANDIDATES = 5;

export type LocateResult =
  | { kind: 'terminal'; url: string; stale: boolean }
  | { kind: 'gateway'; candidates: { url: string; hostname: string }[] }
  | { kind: 'none'; reason: 'not_found' | 'no_gateway_seen' };

// One answer for every reason a code does not resolve (malformed, unknown, used, expired, the
// gateway belongs to another tenant). A caller who holds no valid code must not be able to tell
// these apart, or locate becomes an oracle for which codes exist.
const NOT_FOUND: LocateResult = { kind: 'none', reason: 'not_found' };
const NO_GATEWAY: LocateResult = { kind: 'none', reason: 'no_gateway_seen' };

const WHERE_NOT_FOUND = 'Uređaj nije pronađen.';
const LOCATOR_RE = /^[0-9a-f]{64}$/i;

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function isPrivateIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some((n) => n > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * An announced address is shown to whoever later presents a valid code, and the browser is sent
 * there. An unauthenticated announce must therefore not be able to plant a public host: only
 * http(s) to a private IPv4 or a `.local` name is accepted, and only the origin is kept (no
 * path, query or credentials to smuggle anything with).
 */
export function normalizeLanUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new BadRequestException('Adresa nije ispravna.');
  }
  const okProtocol = url.protocol === 'http:' || url.protocol === 'https:';
  const host = url.hostname.toLowerCase();
  const okHost = isPrivateIpv4(host) || /^[a-z0-9-]+\.local$/.test(host);
  if (!okProtocol || !okHost || url.username || url.password) {
    throw new BadRequestException('Adresa nije ispravna.');
  }
  return `${url.protocol}//${url.host}`;
}

function origin(url: string): string {
  return url.replace(/\/+$/, '');
}

@Injectable()
export class LocateService {
  constructor(
    @Inject('DRIZZLE_DB') private readonly db: any,
    @Optional() @Inject(LOCATE_CLOCK) private readonly now: () => Date = () => new Date()
  ) {}

  /**
   * Public: a device that holds only a code asks where its gateway is. NEVER writes to the
   * grant (the gateway still has to claim it) and never answers anything without a live code:
   * the public IP only narrows the gateways a valid code already entitles the caller to see.
   */
  async locate(rawCode: string, callerIp: string): Promise<LocateResult> {
    if (typeof rawCode !== 'string' || !isWellFormedCode(rawCode)) return NOT_FOUND;
    const code = normalizeCode(rawCode);
    const now = this.now();

    const [grant] = await this.db
      .select({
        tenantId: schema.devicePairingCodes.tenantId,
        deviceType: schema.devicePairingCodes.deviceType,
        authorityDeviceId: schema.devicePairingCodes.authorityDeviceId,
      })
      .from(schema.devicePairingCodes)
      .where(
        and(
          eq(schema.devicePairingCodes.codeHash, sha256Hex(code)),
          isNull(schema.devicePairingCodes.redeemedAt),
          gt(schema.devicePairingCodes.expiresAt, now)
        )
      )
      .limit(1);
    if (!grant) return NOT_FOUND;

    if ((grant.deviceType === 'pos' || grant.deviceType === 'kds') && grant.authorityDeviceId) {
      // Tenant predicate: devices.id is a plain FK, so only this filter keeps a grant of one
      // tenant from resolving to another tenant's gateway address.
      const [gateway] = await this.db
        .select({
          status: schema.devices.status,
          lanUrls: schema.devices.lanUrls,
          lastSeenAt: schema.devices.lastSeenAt,
        })
        .from(schema.devices)
        .where(
          and(
            eq(schema.devices.id, grant.authorityDeviceId),
            eq(schema.devices.tenantId, grant.tenantId),
            eq(schema.devices.deviceType, 'site_gateway')
          )
        )
        .limit(1);
      if (!gateway) return NOT_FOUND;
      const first = gateway.status === 'active' ? gateway.lanUrls?.[0] : undefined;
      if (!first) return NO_GATEWAY;
      const page = grant.deviceType === 'pos' ? 'kasa' : 'kuhinja';
      const seen = gateway.lastSeenAt ? new Date(gateway.lastSeenAt).getTime() : null;
      return {
        kind: 'terminal',
        url: `${origin(first)}/${page}/#kod=${code}`,
        stale: seen === null || now.getTime() - seen > STALE_AFTER_MS,
      };
    }

    if (grant.deviceType === 'site_gateway' && !grant.authorityDeviceId) {
      const rows: { lanUrls: string[]; hostname: string }[] = await this.db
        .select({
          lanUrls: schema.gatewayAnnouncements.lanUrls,
          hostname: schema.gatewayAnnouncements.hostname,
        })
        .from(schema.gatewayAnnouncements)
        .where(
          and(
            eq(schema.gatewayAnnouncements.publicIp, callerIp),
            gt(
              schema.gatewayAnnouncements.lastSeenAt,
              new Date(now.getTime() - ANNOUNCEMENT_WINDOW_MS)
            )
          )
        )
        .orderBy(desc(schema.gatewayAnnouncements.lastSeenAt))
        .limit(MAX_CANDIDATES);
      const candidates = rows
        .filter((r) => r.lanUrls?.[0])
        .map((r) => ({ url: `${origin(r.lanUrls[0])}/#kod=${code}`, hostname: r.hostname }));
      return candidates.length ? { kind: 'gateway', candidates } : NO_GATEWAY;
    }

    // Any other grant (owner phone, back-office terminal) has no LAN address to give.
    return NOT_FOUND;
  }

  /** Public: an unlinked gateway says where it is. One row per announce id, last write wins. */
  async announce(
    input: { announceId: string; lanUrls: string[]; hostname: string },
    callerIp: string
  ): Promise<{ ok: true }> {
    const lanUrls = input.lanUrls.map(normalizeLanUrl);
    const now = this.now();
    await this.db
      .insert(schema.gatewayAnnouncements)
      .values({
        announceId: input.announceId,
        publicIp: callerIp,
        lanUrls,
        hostname: input.hostname,
        lastSeenAt: now,
      })
      .onConflictDoUpdate({
        target: schema.gatewayAnnouncements.announceId,
        set: { publicIp: callerIp, lanUrls, hostname: input.hostname, lastSeenAt: now },
      });
    await this.db
      .delete(schema.gatewayAnnouncements)
      .where(
        and(
          eq(schema.gatewayAnnouncements.publicIp, callerIp),
          lt(
            schema.gatewayAnnouncements.lastSeenAt,
            new Date(now.getTime() - ANNOUNCEMENT_RETENTION_MS)
          )
        )
      );
    return { ok: true };
  }

  /**
   * Public: a paired terminal holding only its locator token asks for its gateway's current
   * address. Reads the parent's latest stored lan_urls every time (the gateway's address can
   * change after pairing, e.g. DHCP), never a copy made at pairing. Every miss is the same 404.
   */
  async where(locatorToken: string): Promise<{ url: string }> {
    if (typeof locatorToken !== 'string' || !LOCATOR_RE.test(locatorToken)) {
      throw new NotFoundException(WHERE_NOT_FOUND);
    }
    const [terminal] = await this.db
      .select({
        tenantId: schema.devices.tenantId,
        parentDeviceId: schema.devices.parentDeviceId,
      })
      .from(schema.devices)
      .where(
        and(
          eq(schema.devices.locatorHash, sha256Hex(locatorToken)),
          eq(schema.devices.status, 'active')
        )
      )
      .limit(1);
    if (!terminal?.parentDeviceId) throw new NotFoundException(WHERE_NOT_FOUND);

    const [gateway] = await this.db
      .select({ lanUrls: schema.devices.lanUrls })
      .from(schema.devices)
      .where(
        and(
          eq(schema.devices.id, terminal.parentDeviceId),
          eq(schema.devices.tenantId, terminal.tenantId),
          eq(schema.devices.deviceType, 'site_gateway'),
          eq(schema.devices.status, 'active')
        )
      )
      .limit(1);
    const first = gateway?.lanUrls?.[0];
    if (!first) throw new NotFoundException(WHERE_NOT_FOUND);
    return { url: origin(first) };
  }
}
