import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PAIRING_CODE_ALPHABET, isWellFormedCode, normalizeCode } from '@pos/contracts';
// hashCode normalises before hashing, so a typed and a displayed spelling find the same row.
import { hashCode } from '@platform/onboarding/pairing/node';
import { and, asc, eq, gt, isNotNull, isNull, lt, ne, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { CLAIM_CODE_TTL_MS, generateClaimCode } from './claim-code';

/** Injection token for the clock, so tests can move time instead of sleeping. */
export const LOCATE_CLOCK = 'LOCATE_CLOCK';

const ANNOUNCEMENT_WINDOW_MS = 10 * 60 * 1000;
/** Rows older than this are noise; pruned per public IP on each announce so the table stays small. */
const ANNOUNCEMENT_RETENTION_MS = 60 * 60 * 1000;
/** Also the cap on live announcements per public IP, so a flood cannot crowd out the real one. */
const MAX_CANDIDATES = 5;

/** What the wizard may see of the gateways its own link code was offered. */
export interface LocatedCandidates {
  /** locate has offered announced gateways for this code (from the restaurant's address). */
  located: boolean;
  /** The announcement already picked for the code, if any. */
  picked: string | null;
  candidates: { hostname: string; announceId: string; fingerprint: string }[];
}

export type LocateResult =
  /** A till or kitchen-screen code: those devices are added by approval now, not by code. */
  | { kind: 'terminal' }
  | {
      kind: 'gateway';
      candidates: { url: string; hostname: string; announceId: string; fingerprint: string }[];
    }
  | { kind: 'none'; reason: 'not_found' | 'no_gateway_seen' };

// One answer for every reason a code does not resolve (malformed, unknown, used, expired, the
// gateway belongs to another tenant). A caller who holds no valid code must not be able to tell
// these apart, or locate becomes an oracle for which codes exist.
const NOT_FOUND: LocateResult = { kind: 'none', reason: 'not_found' };
const NO_GATEWAY: LocateResult = { kind: 'none', reason: 'no_gateway_seen' };
const TERMINAL_CODE: LocateResult = { kind: 'terminal' };

const SELECT_NOT_FOUND = 'Kod ili objava nisu pronađeni.';
const WHERE_NOT_FOUND = 'Uređaj nije pronađen.';
const LOCATOR_RE = /^[0-9a-f]{64}$/i;

/**
 * SHA-256 hex for the secrets this module owns: announcement secrets (gateway_announcements.
 * secret_hash) and terminal locator tokens (devices.locator_hash). Exported so every writer and
 * reader of those two columns hashes with this one helper; device credentials use the shared
 * package's hashCredential instead.
 */
export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * Four characters of the code alphabet derived from the announcement's secret hash. The gateway
 * shows the same four on its own screen, so the operator can tell the real gateway from a fake
 * announcement on the same network without anyone typing a secret.
 */
export function fingerprintOf(secretHash: string): string {
  let out = '';
  for (let i = 0; i < 4; i++) {
    const byte = parseInt(secretHash.slice(i * 2, i * 2 + 2), 16);
    out += PAIRING_CODE_ALPHABET[byte % PAIRING_CODE_ALPHABET.length];
  }
  return out;
}

/**
 * True when the address cannot be a real client on the public internet: loopback, RFC 1918,
 * link-local, CGNAT, unique-local IPv6, or no address at all. If request.ip looks like this, the
 * API sits behind a proxy and TRUST_PROXY_HOPS is wrong, so every client would share one "public
 * IP" and the announcement match would hand LAN URLs to strangers. Both routes fail closed.
 */
export function isPrivateOrLoopbackIp(ip: unknown): boolean {
  if (typeof ip !== 'string' || !ip) return true;
  const v = ip.toLowerCase().replace(/^::ffff:/, '');
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  return v === '::1' || v === '::' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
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
          eq(schema.devicePairingCodes.codeHash, hashCode(code)),
          isNull(schema.devicePairingCodes.redeemedAt),
          gt(schema.devicePairingCodes.expiresAt, now)
        )
      )
      .limit(1);
    if (!grant) return NOT_FOUND;

    if (grant.deviceType === 'pos' || grant.deviceType === 'kds') {
      // A till or kitchen-screen code issued before those were added by approval. The gateway no
      // longer redeems one, so there is nowhere to send the device: the start page says how a
      // device is added now. No gateway address is looked up or returned; the answer only says
      // what kind of code this is, which a holder of the live code already knew.
      return TERMINAL_CODE;
    }

    if (grant.deviceType === 'site_gateway' && !grant.authorityDeviceId) {
      // Behind a mis-set proxy every caller shares one address; matching on it would show LAN
      // URLs to strangers. Say nothing rather than guess.
      if (isPrivateOrLoopbackIp(callerIp)) return NO_GATEWAY;
      const rows: {
        announceId: string;
        lanUrls: string[];
        hostname: string;
        secretHash: string | null;
      }[] = await this.db
        .select({
          announceId: schema.gatewayAnnouncements.announceId,
          lanUrls: schema.gatewayAnnouncements.lanUrls,
          hostname: schema.gatewayAnnouncements.hostname,
          secretHash: schema.gatewayAnnouncements.secretHash,
        })
        .from(schema.gatewayAnnouncements)
        .where(
          and(
            eq(schema.gatewayAnnouncements.publicIp, callerIp),
            isNotNull(schema.gatewayAnnouncements.secretHash),
            // An owner already claimed this gateway by its own code; it is spoken for and must not
            // be offered to a second link code as well.
            isNull(schema.gatewayAnnouncements.claimedAt),
            gt(
              schema.gatewayAnnouncements.lastSeenAt,
              new Date(now.getTime() - ANNOUNCEMENT_WINDOW_MS)
            )
          )
        )
        // Oldest first: an attacker's fresh announcements must not displace the real gateway's.
        .orderBy(asc(schema.gatewayAnnouncements.firstSeenAt))
        .limit(MAX_CANDIDATES);
      const candidates = rows
        .filter((r) => r.lanUrls?.[0] && r.secretHash)
        .map((r) => ({
          url: `${origin(r.lanUrls[0])}/#kod=${code}`,
          hostname: r.hostname,
          announceId: r.announceId,
          fingerprint: fingerprintOf(r.secretHash as string),
        }));
      if (!candidates.length) return NO_GATEWAY;
      // The ONE write locate makes. It marks the code as "offered to a browser" and remembers the
      // public address it was offered to (the candidates and the owner's pick are matched on that
      // address, not on whoever calls later). It can only tighten things: redeem then demands a recorded pick. It is a conditional UPDATE on a code
      // that already proved live above, idempotent (located_at IS NULL), and it grants nothing, so
      // a repeated or racing locate cannot widen who may redeem. It never touches redeemed_at.
      await this.db
        .update(schema.devicePairingCodes)
        .set({ locatedAt: now, locatedIp: callerIp })
        .where(
          and(
            eq(schema.devicePairingCodes.codeHash, hashCode(code)),
            eq(schema.devicePairingCodes.deviceType, 'site_gateway'),
            isNull(schema.devicePairingCodes.redeemedAt),
            isNull(schema.devicePairingCodes.locatedAt),
            gt(schema.devicePairingCodes.expiresAt, now)
          )
        );
      return { kind: 'gateway', candidates };
    }

    // Any other grant (owner phone, back-office terminal) has no LAN address to give.
    return NOT_FOUND;
  }

  /**
   * Authenticated: the wizard asks which announced gateways its own live link code was offered.
   * The announcements are matched on the address LOCATE recorded on the code (located_ip), not on
   * the caller's, so an owner away from the restaurant still sees what the device at the
   * restaurant was shown. The code is looked up with the session's tenant in the predicate; an
   * unknown code, another tenant's code and a code that was never located all answer the same
   * empty shape. The fingerprint on each candidate stays the check against a planted announcement.
   */
  async candidatesForCode(rawCode: string, tenantId: string): Promise<LocatedCandidates> {
    const empty: LocatedCandidates = { located: false, picked: null, candidates: [] };
    if (typeof rawCode !== 'string' || !isWellFormedCode(rawCode) || !tenantId) return empty;
    const now = this.now();
    const [code] = await this.db
      .select({
        locatedIp: schema.devicePairingCodes.locatedIp,
        picked: schema.devicePairingCodes.locatedAnnounceId,
      })
      .from(schema.devicePairingCodes)
      .where(
        and(
          eq(schema.devicePairingCodes.codeHash, hashCode(rawCode)),
          eq(schema.devicePairingCodes.tenantId, tenantId),
          eq(schema.devicePairingCodes.deviceType, 'site_gateway'),
          isNull(schema.devicePairingCodes.authorityDeviceId),
          isNull(schema.devicePairingCodes.redeemedAt),
          gt(schema.devicePairingCodes.expiresAt, now),
          isNotNull(schema.devicePairingCodes.locatedIp)
        )
      )
      .limit(1);
    if (!code?.locatedIp) return empty;

    const rows: { announceId: string; hostname: string; secretHash: string | null }[] =
      await this.db
        .select({
          announceId: schema.gatewayAnnouncements.announceId,
          hostname: schema.gatewayAnnouncements.hostname,
          secretHash: schema.gatewayAnnouncements.secretHash,
        })
        .from(schema.gatewayAnnouncements)
        .where(
          and(
            eq(schema.gatewayAnnouncements.publicIp, code.locatedIp),
            isNotNull(schema.gatewayAnnouncements.secretHash),
            // Claimed by its own code: not a candidate, as in locate.
            isNull(schema.gatewayAnnouncements.claimedAt),
            gt(
              schema.gatewayAnnouncements.lastSeenAt,
              new Date(now.getTime() - ANNOUNCEMENT_WINDOW_MS)
            )
          )
        )
        // Oldest first, as in locate: fresh announcements must not displace the real gateway.
        .orderBy(asc(schema.gatewayAnnouncements.firstSeenAt))
        .limit(MAX_CANDIDATES);
    return {
      located: true,
      picked: code.picked ?? null,
      candidates: rows
        .filter((r) => r.secretHash)
        .map((r) => ({
          hostname: r.hostname,
          announceId: r.announceId,
          fingerprint: fingerprintOf(r.secretHash as string),
        })),
    };
  }

  /**
   * Authenticated: the wizard records which announcement the owner picked for this gateway link
   * code. Separate from locate, which only marks the code. That the announcement is live, from the
   * address locate recorded on the code (not the caller's) and has a secret is part of the UPDATE
   * itself, so the grant is only touched when it is still a live, unredeemed, already located
   * gateway link code of the session's tenant. A miss is the same 404; a code that already has a
   * pick answers 409, because the first pick is final.
   */
  async selectCandidate(
    rawCode: string,
    announceId: string,
    tenantId: string
  ): Promise<{ ok: true }> {
    if (typeof rawCode !== 'string' || !isWellFormedCode(rawCode) || !tenantId) {
      throw new NotFoundException(SELECT_NOT_FOUND);
    }
    const now = this.now();
    const liveSince = new Date(now.getTime() - ANNOUNCEMENT_WINDOW_MS);
    const updated = await this.db
      .update(schema.devicePairingCodes)
      .set({
        locatedAnnounceId: announceId,
        locatedAt: sql`coalesce(${schema.devicePairingCodes.locatedAt}, ${now})`,
      })
      .where(
        and(
          eq(schema.devicePairingCodes.codeHash, hashCode(rawCode)),
          // The code must be this restaurant's own, and the first pick is final: a second select
          // (or one from a session of another tenant) matches nothing.
          eq(schema.devicePairingCodes.tenantId, tenantId),
          isNull(schema.devicePairingCodes.locatedAnnounceId),
          isNotNull(schema.devicePairingCodes.locatedIp),
          eq(schema.devicePairingCodes.deviceType, 'site_gateway'),
          isNull(schema.devicePairingCodes.authorityDeviceId),
          isNull(schema.devicePairingCodes.redeemedAt),
          gt(schema.devicePairingCodes.expiresAt, now),
          sql`exists (select 1 from ${schema.gatewayAnnouncements}
                where ${schema.gatewayAnnouncements.announceId} = ${announceId}
                  and ${schema.gatewayAnnouncements.publicIp} = ${schema.devicePairingCodes.locatedIp}
                  and ${schema.gatewayAnnouncements.secretHash} is not null
                  and ${schema.gatewayAnnouncements.claimedAt} is null
                  and ${schema.gatewayAnnouncements.lastSeenAt} > ${liveSince})`
        )
      )
      .returning({ id: schema.devicePairingCodes.id });
    if (!updated.length) {
      // Read-only and tenant-scoped, only to give an honest reason; it decided nothing.
      const [own] = await this.db
        .select({ picked: schema.devicePairingCodes.locatedAnnounceId })
        .from(schema.devicePairingCodes)
        .where(
          and(
            eq(schema.devicePairingCodes.codeHash, hashCode(rawCode)),
            eq(schema.devicePairingCodes.tenantId, tenantId),
            isNull(schema.devicePairingCodes.redeemedAt),
            gt(schema.devicePairingCodes.expiresAt, now)
          )
        )
        .limit(1);
      if (own?.picked) {
        throw new ConflictException(
          'Gateway je za ovaj kod već izabran. Napravite novi kod ako ste izabrali pogrešan.'
        );
      }
      throw new NotFoundException(SELECT_NOT_FOUND);
    }
    return { ok: true };
  }

  /**
   * Public: an unlinked gateway says where it is. The first announce of an id creates the row and
   * returns its secret ONCE (only the hash is stored); a repeat announce must present that secret,
   * so nobody can take over or rewrite another gateway's announcement. At most five live ids per
   * public IP; the count and the write run under one per-IP advisory lock so two simultaneous
   * announces cannot both slip under the cap.
   */
  async announce(
    input: {
      announceId: string;
      lanUrls: string[];
      hostname: string;
      secret?: string;
      wantClaimCode?: boolean;
    },
    callerIp: string
  ): Promise<{
    ok: true;
    secret?: string;
    claim?: { code: string; expiresAt: string; expiresInMs: number };
    claimed?: true;
  }> {
    if (isPrivateOrLoopbackIp(callerIp)) {
      throw new ServiceUnavailableException(
        'Server ne vidi javnu adresu uređaja (proxy nije ispravno podešen), pa gateway ne može da se objavi.'
      );
    }
    const lanUrls = input.lanUrls.map(normalizeLanUrl);
    const now = this.now();
    const liveSince = new Date(now.getTime() - ANNOUNCEMENT_WINDOW_MS);
    return this.db.transaction(async (tx: any) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'gw-announce:' + callerIp}))`);
      const [existing] = await tx
        .select({ secretHash: schema.gatewayAnnouncements.secretHash })
        .from(schema.gatewayAnnouncements)
        .where(eq(schema.gatewayAnnouncements.announceId, input.announceId))
        .limit(1);
      if (existing) {
        const presented = input.secret ? sha256Hex(input.secret) : '';
        const stored: string = existing.secretHash ?? '';
        const same =
          stored.length > 0 &&
          stored.length === presented.length &&
          crypto.timingSafeEqual(Buffer.from(stored), Buffer.from(presented));
        if (!same) throw new ConflictException('Ovaj identifikator objave je već u upotrebi.');
      }
      const [live] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.gatewayAnnouncements)
        .where(
          and(
            eq(schema.gatewayAnnouncements.publicIp, callerIp),
            gt(schema.gatewayAnnouncements.lastSeenAt, liveSince),
            ne(schema.gatewayAnnouncements.announceId, input.announceId)
          )
        );
      if ((live?.n ?? 0) >= MAX_CANDIDATES) {
        throw new HttpException(
          'Sa ove mreže je već objavljeno previše uređaja. Sačekajte nekoliko minuta i pokušajte ponovo.',
          HttpStatus.TOO_MANY_REQUESTS
        );
      }
      const secret = existing ? undefined : crypto.randomBytes(32).toString('hex');
      const [upserted]: { claimedAt: Date | null }[] = await tx
        .insert(schema.gatewayAnnouncements)
        .values({
          announceId: input.announceId,
          publicIp: callerIp,
          lanUrls,
          hostname: input.hostname,
          lastSeenAt: now,
          firstSeenAt: now,
          secretHash: secret ? sha256Hex(secret) : null,
        })
        .onConflictDoUpdate({
          target: schema.gatewayAnnouncements.announceId,
          set: { publicIp: callerIp, lanUrls, hostname: input.hostname, lastSeenAt: now },
        })
        .returning({ claimedAt: schema.gatewayAnnouncements.claimedAt });
      await tx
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
      // Mint only past the secret check above (first announce, or the matching secret), and only
      // while nobody has claimed the announcement. The UPDATE itself is the guard: a claim that
      // lands between the upsert and here leaves claimed_at set and this matches no row.
      let claim: { code: string; expiresAt: string; expiresInMs: number } | undefined;
      // Claimed but not yet redeemed: the gateway must keep polling the status route even after its
      // code ran out by its own clock, or a claim made in the code's last seconds strands it (no
      // new code is ever minted for a claimed row, so it would wait for one forever).
      let claimed = Boolean(upserted?.claimedAt);
      if (input.wantClaimCode) {
        const code = generateClaimCode();
        const expiresAt = new Date(now.getTime() + CLAIM_CODE_TTL_MS);
        const minted = await tx
          .update(schema.gatewayAnnouncements)
          .set({ claimCodeHash: sha256Hex(code), claimExpiresAt: expiresAt })
          .where(
            and(
              eq(schema.gatewayAnnouncements.announceId, input.announceId),
              isNull(schema.gatewayAnnouncements.claimedAt)
            )
          )
          .returning({ announceId: schema.gatewayAnnouncements.announceId });
        // expiresInMs is what the gateway keeps (receive time + TTL): its own clock may be far off
        // the cloud's. expiresAt stays for a gateway that still reads it.
        if (minted.length > 0) {
          claim = { code, expiresAt: expiresAt.toISOString(), expiresInMs: CLAIM_CODE_TTL_MS };
        } else {
          // The upserted row exists and the only other predicate is claimed_at IS NULL: a claim
          // landed between the upsert and here.
          claimed = true;
        }
      }
      return {
        ok: true as const,
        ...(secret ? { secret } : {}),
        ...(claim ? { claim } : {}),
        ...(claimed ? { claimed: true as const } : {}),
      };
    });
  }

  /**
   * Authenticated: where the caller's own location's gateway lives on its LAN, for the banner a
   * legacy (cloud-served) till or kitchen screen shows. Bare origin; the client appends /kasa/ or
   * /kuhinja/. Tenant and employee come from the session, never from the client. The location is
   * read from the employee's own row (employees.location_id), not from the request: a till of one
   * branch must not be sent to another branch's gateway. An employee with no location is only
   * answered when the tenant's gateways sit in a single location; across several, null beats a
   * guess. Null is an honest "no gateway to point at", never a guess.
   */
  async gatewayAddress(tenantId: string, employeeId: string): Promise<{ url: string | null }> {
    if (typeof tenantId !== 'string' || !tenantId) return { url: null };
    if (typeof employeeId !== 'string' || !employeeId) return { url: null };
    const [employee] = await this.db
      .select({ locationId: schema.employees.locationId })
      .from(schema.employees)
      .where(and(eq(schema.employees.id, employeeId), eq(schema.employees.tenantId, tenantId)))
      .limit(1);
    if (!employee) return { url: null };
    const locationId: string | null = employee.locationId ?? null;
    const rows: { lanUrls: string[] | null; locationId: string | null }[] = await this.db
      .select({ lanUrls: schema.devices.lanUrls, locationId: schema.devices.locationId })
      .from(schema.devices)
      .where(
        and(
          eq(schema.devices.tenantId, tenantId),
          eq(schema.devices.deviceType, 'site_gateway'),
          eq(schema.devices.status, 'active'),
          locationId ? eq(schema.devices.locationId, locationId) : undefined
        )
      )
      // The gateway heard from most recently is the one the staff can actually reach.
      .orderBy(sql`${schema.devices.lastSeenAt} desc nulls last`);
    if (!locationId && new Set(rows.map((r) => r.locationId)).size > 1) return { url: null };
    for (const row of rows) {
      for (const candidate of row.lanUrls ?? []) {
        // Same rule as the start page: the stored value is re-checked here rather than trusted,
        // because the browser is sent to whatever this returns.
        try {
          return { url: normalizeLanUrl(candidate) };
        } catch {
          continue;
        }
      }
    }
    return { url: null };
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
