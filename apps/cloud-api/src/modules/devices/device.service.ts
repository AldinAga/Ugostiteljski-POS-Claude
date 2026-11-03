import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import {
  PAIRING_CODE_TTL_MS,
  formatCode,
  generatePairingCode,
  normalizeCode,
} from '@pos/contracts';
import * as schema from '../../database/schema';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import {
  GeneratePairingCodeDto,
  RedeemPairingCodeDto,
  DeviceHeartbeatDto,
  HeartbeatTerminalDto,
  SubmitTerminalRequestDto,
} from './device.dto';
import {
  authenticateGateway as authenticateGatewayCredential,
  type AuthenticatedGateway,
} from '../../common/auth/gateway-auth';
import { ParentLinkClient } from '../parent-link/parent-link.client';
import { ParentRequestError } from '../parent-link/parent-link.errors';
import { OnboardingService } from '../onboarding/onboarding.service';
import { normalizeLanUrl } from '../onboarding/locate.service';

const CREDENTIAL_BYTES = 32;

/** Terminals that run behind a site gateway; the gateway vouches for them. */
const GATEWAY_BOUND_TYPES: ReadonlyArray<string> = ['pos', 'kds'];

const TERMINAL_TYPES = ['pos', 'kds'] as const;

/**
 * How soon a gateway calls again. It used to drop to 5 s while a till code bound to it was open,
 * so the claim felt instant; tills and kitchen screens no longer have codes, and pairing requests
 * travel on the relay's own poll, so one steady cadence is left.
 */
const IDLE_HEARTBEAT_SEC = 45;

/** A device heard from within this long (cloud clock) counts as on the network. */
const ONLINE_WINDOW_MS = 2 * 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the wizard shows per device (a device waiting for approval is a pairing request instead). */
export type DeviceLinkStatus = 'linked' | 'online' | 'offline';

export interface DeviceSummary {
  /** The device id. */
  id: string;
  name: string;
  deviceType: string;
  status: DeviceLinkStatus;
  lastSeenAt: string | null;
  stationName: string | null;
  pairedOffline: boolean;
}

export interface GatewaySummary extends DeviceSummary {
  /** The addresses the gateway reported on its last heartbeat (private http(s) origins only). */
  lanUrls: string[];
}

export interface LocationStatus {
  gateway: GatewaySummary | null;
  terminals: DeviceSummary[];
  /** Pre-v18 local terminal rows the gateway cannot name; shown as a count only. */
  legacyTerminalCount: number;
}

/**
 * The status rule, on cloud time only (last_seen_at is always written from the cloud's clock):
 * a device is `online`/`offline` only once it has been heard from AFTER its code was claimed.
 * Before that it is merely `linked`, because redemption alone says nothing about the device
 * running. A device with no claim row (paired while the cloud was unreachable) has nothing to
 * be later than, so any report from the gateway counts.
 */
function linkStatusOf(
  lastSeenAt: Date | null,
  redeemedAt: Date | null,
  now: Date
): DeviceLinkStatus {
  if (!lastSeenAt) return 'linked';
  if (redeemedAt && lastSeenAt.getTime() <= redeemedAt.getTime()) return 'linked';
  return now.getTime() - lastSeenAt.getTime() < ONLINE_WINDOW_MS ? 'online' : 'offline';
}

function toMillis(value: string | null | undefined): number {
  const ms = value ? new Date(value).getTime() : NaN;
  return Number.isNaN(ms) ? -Infinity : ms;
}

export interface HeartbeatResult {
  deviceId: string;
  lastSeenAt: Date;
  /** Always 45 now; kept in the answer because every gateway build reads it. */
  nextHeartbeatSec: number;
  /** Revoked terminals that are children of THIS gateway; always empty for other device types. */
  revokedTerminalIds: string[];
  /**
   * Offline-paired terminals reported in this beat that, after the upsert, are active children of
   * THIS gateway in this tenant. The gateway links only these ids to the cloud; an id held by
   * another gateway or tenant is never listed. Always empty for other device types.
   */
  linkedOfflineTerminalIds: string[];
}

/** How far back a gateway heartbeat lists revoked terminals (revokedTerminalIds). */
const REVOCATION_LOOKBACK_MS = 7 * 24 * 3600_000;

/** A pairing request lives at most this long from the moment the cloud receives it. */
const TERMINAL_REQUEST_TTL_MIN = 10;

/** Pending, unexpired requests one gateway may hold in the cloud (the plan's limit of 5). */
const TERMINAL_REQUEST_MAX_PENDING = 5;

const REQUEST_NOT_FOUND = { code: 'REQUEST_NOT_FOUND', message: 'Zahtev nije pronađen.' };

/** One waiting pairing request as the owner sees it. */
export interface TerminalRequestView {
  id: string;
  deviceType: 'pos' | 'kds';
  suggestedName: string;
  verificationCode: string;
  createdAt: string;
  expiresAt: string;
  /** Another waiting request of the same location shows the same number. */
  duplicateCode: boolean;
}

/** A decision the gateway has not acknowledged yet; `claim` only on an approval it can apply. */
export interface TerminalDecision {
  localRequestId: string;
  status: 'approved' | 'rejected';
  claim?: TerminalClaimResult;
}

const USE_DEVICE_APPROVAL = {
  code: 'USE_DEVICE_APPROVAL',
  message:
    'Kase i kuhinjski ekrani se sada dodaju bez koda: uređaj zatraži odobrenje, a vi ga odobrite u Upravljanju lokalom → Povezivanje restorana.',
};
const TERMINAL_FIELDS_RETIRED = {
  code: 'TERMINAL_FIELDS_RETIRED',
  message:
    'Gateway i stanica se više ne zadaju uz kod za uređaj: kase i kuhinjski ekrani se dodaju odobravanjem.',
};

/** The tenant always comes from the authenticated request, never from the body. */
export type GeneratePairingCodeInput = GeneratePairingCodeDto & { tenantId: string };

/** SHA-256 hex digest — deterministic lookup hash for high-entropy random secrets
 * (pairing codes, device credentials). NOT for human-chosen passwords/PINs, which
 * use PasswordHasherService (Argon2id) elsewhere — see design doc §3 for rationale. */
function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function generateCredential(): string {
  return crypto.randomBytes(CREDENTIAL_BYTES).toString('hex');
}

/** Strips the credential/code hash before returning a device/pairing-code row to callers. */
function toPublicDevice(device: schema.Device) {
  const { credentialHash: _credentialHash, ...rest } = device;
  return rest;
}

/** What a gateway gets back for a terminal it just claimed. There is no credential: the gateway vouches. */
export interface TerminalClaimResult {
  deviceId: string;
  deviceType: 'pos' | 'kds';
  name: string;
  kitchenStationId: string | null;
  tenantId: string;
  locationId: string | null;
  /** Shown once; only its SHA-256 is stored (devices.locator_hash). */
  locatorToken: string;
}

export interface RedeemResult {
  deviceId: string;
  credential: string;
  device: ReturnType<typeof toPublicDevice>;
  /** site_gateway only: the Centralni admin installation activation code (valid 72 h). */
  activationCode?: string;
  activationCodeExpiresAt?: string;
  /** site_gateway only, when no code could be obtained: why, in Serbian. */
  activationCodeError?: string;
  /**
   * site_gateway only: the restaurant (tenant) name, for the gateway's own page. Null when it
   * could not be read; the pairing never depends on it. Deliberately NOT part of toPublicDevice,
   * a synchronous mapper shared by findAll, findByIdPublic and revoke.
   */
  restaurantName?: string | null;
  /** site_gateway only: the name of the location the code was issued for; null if unreadable. */
  locationName?: string | null;
}

@Injectable()
export class DeviceService {
  private readonly logger = new Logger(DeviceService.name);

  constructor(
    @Inject('DRIZZLE_DB') private db: any,
    // Null when CENTRAL_ADMIN_URL / CENTRAL_ADMIN_SERVICE_TOKEN are not set (ParentLinkModule).
    @Optional()
    @Inject(ParentLinkClient)
    private readonly parentLink: ParentLinkClient | null = null,
    // A gateway heartbeat claims the 'connect' onboarding step through the one claim, never a
    // second implementation. DevicesModule imports OnboardingModule, so Nest always supplies it.
    @Optional()
    @Inject(OnboardingService)
    private readonly onboarding: OnboardingService | null = null
  ) {}

  async generatePairingCode(
    data: GeneratePairingCodeInput,
    createdByEmployeeId?: string,
    // Internal (gateway claim status): the code is born bound to that announcement in the same
    // INSERT, so no moment exists in which it is live and unbound.
    options?: { locatedAnnounceId?: string }
  ) {
    // A till or kitchen screen is added by approving the request it sends through its gateway
    // (approveTerminalRequest). A typed code for one is refused first, before anything is read:
    // an older admin page or script asking for one learns why instead of getting a code no
    // gateway redeems any more.
    if (GATEWAY_BOUND_TYPES.includes(data.deviceType)) {
      throw new BadRequestException(USE_DEVICE_APPROVAL);
    }
    // Only a till or kitchen screen ever had a gateway or a station on its code, and neither
    // gets a code now, so both are refused for every type rather than silently stored. The
    // answer says the field itself is retired: "gateway not found" would send the caller
    // looking for a gateway that is there.
    if (data.gatewayDeviceId || data.kitchenStationId) {
      throw new BadRequestException(TERMINAL_FIELDS_RETIRED);
    }

    if (data.locationId) {
      const [location] = await this.db
        .select()
        .from(schema.locations)
        .where(
          and(
            eq(schema.locations.id, data.locationId),
            eq(schema.locations.tenantId, data.tenantId)
          )
        )
        .limit(1);
      if (!location) {
        throw new BadRequestException('Lokal ne pripada ovom restoranu.');
      }
    }

    const plaintextCode = generatePairingCode();
    const expiresAt = new Date(Date.now() + PAIRING_CODE_TTL_MS);

    // The route answering this is skipped by the audit interceptor (its response holds the plain
    // code), so the code row and its audit entry are written here, together. A code minted for a
    // claimed gateway (locatedAnnounceId) is not audited again: gateway.claim already names the
    // claimer, and status mints one on every poll after the claim.
    return this.db.transaction(async (tx: any) => {
      const [row] = await tx
        .insert(schema.devicePairingCodes)
        .values({
          id: crypto.randomUUID(),
          tenantId: data.tenantId,
          locationId: data.locationId ?? null,
          deviceType: data.deviceType,
          codeHash: sha256Hex(plaintextCode),
          createdByEmployeeId: createdByEmployeeId ?? null,
          authorityDeviceId: null,
          kitchenStationId: null,
          displayName: data.displayName?.trim() || null,
          locatedAnnounceId: options?.locatedAnnounceId ?? null,
          expiresAt,
          createdAt: new Date(),
        })
        .returning();

      if (!options?.locatedAnnounceId) {
        // Never the code, its hash or anything derived from it: audit_logs is read far more widely
        // than the code's 15 minutes of life justify.
        await tx.insert(schema.auditLogs).values({
          tenantId: data.tenantId,
          actorType: createdByEmployeeId ? 'employee' : 'system',
          actorId: createdByEmployeeId ?? null,
          action: 'device.pairing_code.create',
          resourceType: 'device_pairing_code',
          resourceId: row.id,
          locationId: row.locationId ?? null,
          metadata: { deviceType: row.deviceType, expiresAt: row.expiresAt },
        });
      }

      return {
        pairingCodeId: row.id,
        code: plaintextCode,
        displayCode: formatCode(plaintextCode),
        deviceType: row.deviceType,
        expiresAt: row.expiresAt,
      };
    });
  }

  /**
   * What the admin-web connection wizard needs to move on: has the code been redeemed, by which
   * device, and has that device been heard from since. `heardFromSince` is the proof the device
   * is actually running with its new credential -- redemption alone sets last_seen_at to the
   * redemption instant, so only a LATER heartbeat counts.
   */
  async getPairingCodeStatus(id: string, tenantId: string) {
    const [code] = await this.db
      .select()
      .from(schema.devicePairingCodes)
      .where(
        and(eq(schema.devicePairingCodes.id, id), eq(schema.devicePairingCodes.tenantId, tenantId))
      )
      .limit(1);
    if (!code) {
      throw new NotFoundException('Pairing code not found');
    }

    let device: ReturnType<typeof toPublicDevice> | null = null;
    if (code.redeemedDeviceId) {
      const row = await this.findById(code.redeemedDeviceId, tenantId);
      device = row ? toPublicDevice(row) : null;
    }

    const redeemedAt = code.redeemedAt ? new Date(code.redeemedAt) : null;
    const lastSeenAt = device?.lastSeenAt ? new Date(device.lastSeenAt) : null;

    return {
      pairingCodeId: code.id,
      deviceType: code.deviceType,
      locationId: code.locationId,
      expiresAt: code.expiresAt,
      expired: !redeemedAt && new Date(code.expiresAt).getTime() <= Date.now(),
      redeemedAt: code.redeemedAt,
      device: device
        ? {
            id: device.id,
            name: device.name,
            status: device.status,
            platform: device.platform,
            appVersion: device.appVersion,
            lastSeenAt: device.lastSeenAt,
          }
        : null,
      heardFromSince: Boolean(
        redeemedAt && lastSeenAt && device?.status !== 'revoked' && lastSeenAt > redeemedAt
      ),
    };
  }

  /**
   * Redeem a one-time pairing code and register the device it authorizes.
   *
   * Atomic: the whole read-check-insert-claim sequence runs inside a single
   * transaction, and the final "mark the code redeemed" step is a CONDITIONAL
   * UPDATE (`WHERE id = ? AND redeemedAt IS NULL`) whose returned row count is
   * checked. Without this, two concurrent redemptions of the same code could
   * both pass the `if (pairingCode.redeemedAt)` check above (read before either
   * writes) and both create a device — a classic TOCTOU race on a one-time
   * code. If the conditional update matches zero rows, we lost the race: the
   * transaction throws and rolls back (including the just-inserted device row),
   * so exactly one device is ever created per code.
   */
  async redeemPairingCode(data: RedeemPairingCodeDto): Promise<RedeemResult> {
    const paired = await this.claimPairingCode(data);
    if (paired.device.deviceType !== 'site_gateway') return paired;
    // After the commit, never inside it: a slow or absent parent must not hold the pairing
    // transaction open, and a lost redemption race (rolled back above) must never mint an
    // installation at the parent.
    return {
      ...paired,
      ...(await this.readGatewayNames(paired.device.tenantId, paired.device.locationId ?? null)),
      ...(await this.requestGatewayActivation(paired.device)),
    };
  }

  /**
   * Names for the gateway's own page, read after the commit under the tenant of the row the claim
   * just wrote (never a client value). The location is filtered on the tenant too: a code row
   * pointing at another tenant's location must not leak that name. Each read fails alone, to null,
   * and never costs the pairing.
   */
  private async readGatewayNames(
    tenantId: string,
    locationId: string | null
  ): Promise<{ restaurantName: string | null; locationName: string | null }> {
    const restaurantName = await this.readName(tenantId, () =>
      this.db
        .select({ name: schema.tenants.name })
        .from(schema.tenants)
        .where(eq(schema.tenants.id, tenantId))
        .limit(1)
    );
    const locationName = locationId
      ? await this.readName(tenantId, () =>
          this.db
            .select({ name: schema.locations.name })
            .from(schema.locations)
            .where(
              and(eq(schema.locations.id, locationId), eq(schema.locations.tenantId, tenantId))
            )
            .limit(1)
        )
      : null;
    return { restaurantName, locationName };
  }

  private async readName(
    tenantId: string,
    query: () => Promise<Array<{ name: string }>>
  ): Promise<string | null> {
    try {
      const [row] = await query();
      return row?.name ?? null;
    } catch (err) {
      this.logger.warn(`Could not read a name for tenant ${tenantId}: ${(err as Error)?.name}`);
      return null;
    }
  }

  /**
   * Authenticates a site gateway by its own credential. Unknown, revoked, credential-less and
   * not-a-gateway devices, a wrong credential and malformed input all answer the one 401, so a
   * prober learns nothing about which device ids exist. The tenant and location come from the
   * stored row; the caller supplies neither.
   */
  async authenticateGateway(
    id: string | undefined,
    credential: string | undefined
  ): Promise<AuthenticatedGateway> {
    // The check itself lives in common/auth so the terminal guard runs the identical one.
    return authenticateGatewayCredential(this.db, id, credential);
  }

  /**
   * Inserts a till or kitchen screen as a child of `gateway`, inside the caller's transaction. The
   * one place a gateway-vouched terminal row is written (an owner's approval of a pairing
   * request). A till or kitchen screen no longer arrives any other way.
   * The tenant comes from the gateway (its authenticated or tenant-scoped row), never from input.
   *
   * A terminal has no credential of its own; the locator token only lets the terminal find its
   * gateway again. It is returned to the caller once and stored as a hash.
   */
  private async registerTerminalUnderGateway(
    tx: any,
    gateway: AuthenticatedGateway,
    input: {
      deviceType: 'pos' | 'kds';
      name: string;
      kitchenStationId: string | null;
      locationId: string | null;
      platform?: string | null;
      appVersion?: string | null;
      now?: Date;
    }
  ): Promise<{ deviceId: string; locatorToken: string; device: schema.Device }> {
    const now = input.now ?? new Date();
    const locatorToken = crypto.randomBytes(CREDENTIAL_BYTES).toString('hex');
    const [device] = await tx
      .insert(schema.devices)
      .values({
        id: crypto.randomUUID(),
        tenantId: gateway.tenantId,
        locationId: input.locationId,
        deviceType: input.deviceType,
        name: input.name,
        platform: input.platform ?? null,
        appVersion: input.appVersion ?? null,
        credentialHash: null,
        parentDeviceId: gateway.id,
        kitchenStationId: input.kitchenStationId,
        locatorHash: sha256Hex(locatorToken),
        status: 'active',
        registeredAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return { deviceId: device.id, locatorToken, device };
  }

  /**
   * A site gateway relays the pairing requests waiting on its page. Each lands on the row keyed
   * by (gateway, local request id); a re-send changes nothing, not even on a pending row, so the
   * number the owner is comparing cannot be swapped under them and a decided request stays
   * decided. Tenant and location are the gateway's own (from its authenticated row), and the
   * expiry is capped at 10 minutes from receipt by the database clock.
   *
   * `accepted` lists every submitted local id the cloud now holds for this gateway, so the gateway
   * can stop re-sending them.
   *
   * At most TERMINAL_REQUEST_MAX_PENDING requests of one gateway wait at a time, the same ceiling
   * the gateway applies itself; the cloud enforces it again because the gateway is a client. New
   * items beyond it are not stored and not accepted, so the gateway keeps them unrelayed and
   * sends them again once a slot frees. The gateway row is locked FOR UPDATE first, so two
   * submits of one gateway count and insert one after the other and cannot both fill the last slot.
   */
  async submitTerminalRequests(
    gateway: AuthenticatedGateway,
    items: SubmitTerminalRequestDto[]
  ): Promise<{ accepted: string[] }> {
    if (!items.length) return { accepted: [] };
    if (!gateway.locationId) {
      throw new ConflictException({
        code: 'GATEWAY_NO_LOCATION',
        message: 'Gateway nije vezan ni za jedan lokal, pa ne može da traži odobrenje uređaja.',
      });
    }
    const locationId = gateway.locationId;
    const unique = [...new Map(items.map((i) => [i.localRequestId, i])).values()];
    const t = schema.terminalPairingRequests;

    return this.db.transaction(async (tx: any) => {
      await tx
        .select({ id: schema.devices.id })
        .from(schema.devices)
        .where(
          and(eq(schema.devices.id, gateway.id), eq(schema.devices.tenantId, gateway.tenantId))
        )
        .for('update');

      const heldBefore: Array<{ localRequestId: string }> = await tx
        .select({ localRequestId: t.localRequestId })
        .from(t)
        .where(
          and(
            eq(t.tenantId, gateway.tenantId),
            eq(t.gatewayDeviceId, gateway.id),
            inArray(
              t.localRequestId,
              unique.map((i) => i.localRequestId)
            )
          )
        );
      const [{ n: waiting }] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(t)
        .where(
          and(
            eq(t.tenantId, gateway.tenantId),
            eq(t.gatewayDeviceId, gateway.id),
            eq(t.status, 'pending'),
            gt(t.expiresAt, sql`now()`)
          )
        );
      const known = new Set(heldBefore.map((r) => r.localRequestId));
      const fresh = unique
        .filter((i) => !known.has(i.localRequestId))
        .slice(0, Math.max(0, TERMINAL_REQUEST_MAX_PENDING - waiting));

      if (fresh.length) {
        await this.insertTerminalRequests(tx, gateway, locationId, fresh);
      }
      return {
        accepted: [
          ...heldBefore.map((r) => r.localRequestId),
          ...fresh.map((i) => i.localRequestId),
        ],
      };
    });
  }

  private async insertTerminalRequests(
    tx: any,
    gateway: AuthenticatedGateway,
    locationId: string,
    items: SubmitTerminalRequestDto[]
  ): Promise<void> {
    await tx
      .insert(schema.terminalPairingRequests)
      .values(
        items.map((i) => ({
          id: crypto.randomUUID(),
          tenantId: gateway.tenantId,
          locationId,
          gatewayDeviceId: gateway.id,
          localRequestId: i.localRequestId,
          deviceType: i.deviceType,
          suggestedName:
            i.suggestedName.trim() || (i.deviceType === 'pos' ? 'Kasa' : 'Kuhinjski ekran'),
          verificationCode: i.verificationCode,
          status: 'pending' as const,
          expiresAt: sql`least(${new Date(i.expiresAt).toISOString()}::timestamptz, now() + ${sql.raw(
            `interval '${TERMINAL_REQUEST_TTL_MIN} minutes'`
          )})`,
        }))
      )
      // Under the gateway lock a known id never reaches here; DO NOTHING stays as the backstop
      // so the unique key, not a raised error, has the last word on a re-send.
      .onConflictDoNothing({
        target: [
          schema.terminalPairingRequests.gatewayDeviceId,
          schema.terminalPairingRequests.localRequestId,
        ],
      });
  }

  /**
   * What the owner sees in "Povezivanje restorana": requests of one location that are still
   * waiting, newest first. A location of another tenant reads as empty. `duplicateCode` marks a
   * number that another waiting request of the same location also shows; such a request cannot
   * be approved (approveTerminalRequest refuses it with DUPLICATE_CODE) until one is rejected.
   * A missing or malformed location is a caller error, answered as one: an empty list would look
   * exactly like "nobody is waiting".
   */
  async listTerminalRequests(tenantId: string, locationId: string): Promise<TerminalRequestView[]> {
    if (!locationId || !UUID_RE.test(locationId)) {
      throw new BadRequestException({ code: 'LOCATION_REQUIRED', message: 'Izaberite lokal.' });
    }
    const t = schema.terminalPairingRequests;
    const rows: schema.TerminalPairingRequest[] = await this.db
      .select()
      .from(t)
      .where(
        and(
          eq(t.tenantId, tenantId),
          eq(t.locationId, locationId),
          eq(t.status, 'pending'),
          gt(t.expiresAt, sql`now()`)
        )
      )
      .orderBy(desc(t.createdAt));
    const perCode = new Map<string, number>();
    for (const r of rows)
      perCode.set(r.verificationCode, (perCode.get(r.verificationCode) ?? 0) + 1);
    return rows.map((r) => ({
      id: r.id,
      deviceType: r.deviceType,
      suggestedName: r.suggestedName,
      verificationCode: r.verificationCode,
      createdAt: new Date(r.createdAt).toISOString(),
      expiresAt: new Date(r.expiresAt).toISOString(),
      duplicateCode: (perCode.get(r.verificationCode) ?? 0) > 1,
    }));
  }

  /**
   * The owner approves a waiting request: one transaction whose claim is the conditional UPDATE
   * (this tenant, still pending, not expired). A second approve, an approve after a reject and an
   * approve after expiry all find no row and get REQUEST_NOT_PENDING; only the winner goes on to
   * create the terminal. Every later refusal (station, duplicate number, gateway gone) throws
   * inside the transaction, so the claim rolls back and the request stays pending.
   */
  async approveTerminalRequest(
    tenantId: string,
    id: string,
    input: { name: string; kitchenStationId?: string },
    employeeId: string
  ): Promise<{ terminalDeviceId: string }> {
    if (!UUID_RE.test(id)) throw new NotFoundException(REQUEST_NOT_FOUND);
    const t = schema.terminalPairingRequests;

    return this.db.transaction(async (tx: any) => {
      const now = new Date();
      const request = await this.claimPendingRequest(tx, tenantId, id, {
        status: 'approved',
        decidedAt: now,
        decidedByEmployeeId: employeeId,
      });

      let kitchenStationId: string | null = null;
      if (request.deviceType === 'kds') {
        if (!input.kitchenStationId) {
          throw new BadRequestException({
            code: 'STATION_REQUIRED',
            message: 'Izaberite stanicu za kuhinjski ekran.',
          });
        }
        // The station id comes from the client: it is only a lookup key, resolved with the
        // tenant AND the request's location in the predicate. Another location's station and
        // another tenant's station get the same answer.
        const [station] = await tx
          .select({ id: schema.kitchenStations.id })
          .from(schema.kitchenStations)
          .where(
            and(
              eq(schema.kitchenStations.id, input.kitchenStationId),
              eq(schema.kitchenStations.tenantId, tenantId),
              eq(schema.kitchenStations.locationId, request.locationId)
            )
          )
          .limit(1);
        if (!station) {
          throw new BadRequestException({
            code: 'STATION_OTHER_LOCATION',
            message: 'Izabrana stanica ne pripada lokalu ovog uređaja.',
          });
        }
        kitchenStationId = station.id;
      }
      // A till has no station; a station sent for one is ignored rather than stored.

      // Two waiting devices showing the same number: the owner cannot tell which one is in front
      // of them, so neither is approved until the unknown one is rejected.
      const [duplicate] = await tx
        .select({ id: t.id })
        .from(t)
        .where(
          and(
            eq(t.tenantId, tenantId),
            eq(t.locationId, request.locationId),
            eq(t.status, 'pending'),
            gt(t.expiresAt, sql`now()`),
            eq(t.verificationCode, request.verificationCode),
            ne(t.id, request.id)
          )
        )
        .limit(1);
      if (duplicate) {
        throw new ConflictException({
          code: 'DUPLICATE_CODE',
          message: 'Dva uređaja imaju isti broj. Odbijte onaj koji ne prepoznajete.',
        });
      }

      // FOR SHARE on the gateway row: a revoke of this gateway (an UPDATE of the same row) either
      // commits first, and the row no longer matches 'active' here, or waits for this transaction,
      // and its cascade then sees the new terminal and revokes it too. Without the lock a terminal
      // could be born active under a gateway revoked a moment earlier.
      const [gateway] = await tx
        .select({
          id: schema.devices.id,
          tenantId: schema.devices.tenantId,
          locationId: schema.devices.locationId,
        })
        .from(schema.devices)
        .where(
          and(
            eq(schema.devices.id, request.gatewayDeviceId),
            eq(schema.devices.tenantId, tenantId),
            eq(schema.devices.deviceType, 'site_gateway'),
            eq(schema.devices.status, 'active')
          )
        )
        .limit(1)
        .for('share');
      if (!gateway) {
        throw new ConflictException({
          code: 'GATEWAY_NOT_ACTIVE',
          message: 'Gateway koji je poslao ovaj zahtev više nije aktivan. Odbijte zahtev.',
        });
      }
      // The terminal is born at the request's location under this gateway; if the gateway has
      // since been moved, the two would disagree and the terminal would follow a gateway that no
      // longer serves that location. The device has to ask again from where the gateway is now.
      if (gateway.locationId !== request.locationId) {
        throw new ConflictException({
          code: 'GATEWAY_MOVED',
          message:
            'Gateway je u međuvremenu premešten na drugi lokal. Zahtev se mora poslati ponovo.',
        });
      }

      const name = input.name?.trim() || request.suggestedName;
      const { deviceId, locatorToken } = await this.registerTerminalUnderGateway(tx, gateway, {
        deviceType: request.deviceType,
        name,
        kitchenStationId,
        locationId: request.locationId,
        now,
      });

      // The plaintext locator waits here until the gateway acknowledges the decision (it is the
      // only way to hand it over without the gateway holding an open connection).
      await tx
        .update(t)
        .set({ terminalDeviceId: deviceId, kitchenStationId, pendingLocatorToken: locatorToken })
        .where(and(eq(t.id, request.id), eq(t.tenantId, tenantId)))
        .returning({ id: t.id });

      await tx.insert(schema.auditLogs).values({
        tenantId,
        actorType: 'employee',
        actorId: employeeId,
        action: 'device.request.approve',
        resourceType: 'terminal_pairing_request',
        resourceId: request.id,
        locationId: request.locationId,
        after: {
          terminalDeviceId: deviceId,
          deviceType: request.deviceType,
          name,
          kitchenStationId,
        },
        metadata: { gatewayDeviceId: request.gatewayDeviceId },
      });

      return { terminalDeviceId: deviceId };
    });
  }

  /** The owner rejects a waiting request; the same claim as approve, so the two cannot both win. */
  async rejectTerminalRequest(
    tenantId: string,
    id: string,
    employeeId: string
  ): Promise<{ status: 'rejected' }> {
    if (!UUID_RE.test(id)) throw new NotFoundException(REQUEST_NOT_FOUND);
    return this.db.transaction(async (tx: any) => {
      const request = await this.claimPendingRequest(tx, tenantId, id, {
        status: 'rejected',
        decidedAt: new Date(),
        decidedByEmployeeId: employeeId,
      });
      await tx.insert(schema.auditLogs).values({
        tenantId,
        actorType: 'employee',
        actorId: employeeId,
        action: 'device.request.reject',
        resourceType: 'terminal_pairing_request',
        resourceId: request.id,
        locationId: request.locationId,
        metadata: { gatewayDeviceId: request.gatewayDeviceId },
      });
      return { status: 'rejected' as const };
    });
  }

  /**
   * The conditional UPDATE that decides a request. When it matches nothing, a read-only lookup
   * scoped to the same tenant only picks the answer: 404 for a request this tenant does not have
   * (another tenant's looks exactly like an unknown id), 409 for one that is no longer waiting.
   */
  private async claimPendingRequest(
    tx: any,
    tenantId: string,
    id: string,
    set: { status: 'approved' | 'rejected'; decidedAt: Date; decidedByEmployeeId: string }
  ): Promise<schema.TerminalPairingRequest> {
    const t = schema.terminalPairingRequests;
    const [claimed] = await tx
      .update(t)
      .set(set)
      .where(
        and(
          eq(t.id, id),
          eq(t.tenantId, tenantId),
          eq(t.status, 'pending'),
          gt(t.expiresAt, sql`now()`)
        )
      )
      .returning();
    if (claimed) return claimed;

    const [seen] = await tx
      .select({ id: t.id })
      .from(t)
      .where(and(eq(t.id, id), eq(t.tenantId, tenantId)))
      .limit(1);
    if (!seen) throw new NotFoundException(REQUEST_NOT_FOUND);
    throw new ConflictException({
      code: 'REQUEST_NOT_PENDING',
      message: 'Zahtev više ne čeka odobrenje. Osvežite stranu.',
    });
  }

  /**
   * The gateway withdraws a request a till approved while the cloud was unreachable (the gateway
   * minted that terminal itself), so the owner is no longer offered it. The claim is the
   * conditional UPDATE pending -> withdrawn, scoped to this gateway's own id AND tenant; it races
   * approve and reject on the same row, so exactly one of them wins. A withdraw that changes
   * nothing only picks its answer from a read:
   *   - already withdrawn: success again, so a gateway that lost the answer can safely resend;
   *   - rejected or expired: nothing can be minted for it any more; its status is the answer;
   *   - approved: 409 REQUEST_ALREADY_APPROVED, so the gateway knows a cloud terminal exists that
   *     nobody holds (the till's terminal is the one in use) and the owner must revoke it;
   *   - not this gateway's: 404, the same as an unknown id.
   */
  async withdrawTerminalRequest(
    gateway: AuthenticatedGateway,
    localRequestId: string
  ): Promise<{ status: 'withdrawn' | 'rejected' | 'expired' }> {
    const t = schema.terminalPairingRequests;
    const own = and(
      eq(t.gatewayDeviceId, gateway.id),
      eq(t.tenantId, gateway.tenantId),
      eq(t.localRequestId, localRequestId)
    );
    const [claimed] = await this.db
      .update(t)
      .set({ status: 'withdrawn', decidedAt: new Date() })
      .where(and(own, eq(t.status, 'pending')))
      .returning({ id: t.id });
    if (claimed) return { status: 'withdrawn' };

    const [seen]: Array<{ status: string }> = await this.db
      .select({ status: t.status })
      .from(t)
      .where(own)
      .limit(1);
    if (!seen) throw new NotFoundException(REQUEST_NOT_FOUND);
    if (seen.status === 'approved') {
      // The terminal's id reaches the gateway with the approval itself (gatewayDecisions), which
      // stays reported until acknowledged; the error envelope forwards only the code.
      throw new ConflictException({
        code: 'REQUEST_ALREADY_APPROVED',
        message: 'Zahtev je već odobren u Upravljanju lokalom → Povezivanje restorana.',
      });
    }
    return { status: seen.status as 'withdrawn' | 'rejected' | 'expired' };
  }

  /**
   * The decisions this gateway has not acknowledged yet, oldest first. Scoped to the gateway's
   * own id AND tenant (both from its authenticated row). An approved one carries the claim the
   * gateway stores locally, with the plaintext locator; that stays readable until acknowledged,
   * so a gateway that lost the answer gets it again on the next poll.
   */
  async gatewayDecisions(gateway: AuthenticatedGateway): Promise<TerminalDecision[]> {
    const t = schema.terminalPairingRequests;
    const rows: Array<{
      localRequestId: string;
      status: 'approved' | 'rejected';
      locatorToken: string | null;
      deviceId: string | null;
      tenantId: string | null;
      locationId: string | null;
      deviceType: string | null;
      name: string | null;
      kitchenStationId: string | null;
    }> = await this.db
      .select({
        localRequestId: t.localRequestId,
        status: t.status,
        locatorToken: t.pendingLocatorToken,
        deviceId: schema.devices.id,
        tenantId: schema.devices.tenantId,
        locationId: schema.devices.locationId,
        deviceType: schema.devices.deviceType,
        name: schema.devices.name,
        kitchenStationId: schema.devices.kitchenStationId,
      })
      .from(t)
      .leftJoin(
        schema.devices,
        and(
          eq(schema.devices.id, t.terminalDeviceId),
          eq(schema.devices.tenantId, gateway.tenantId)
        )
      )
      .where(
        and(
          eq(t.gatewayDeviceId, gateway.id),
          eq(t.tenantId, gateway.tenantId),
          inArray(t.status, ['approved', 'rejected']),
          isNull(t.acknowledgedAt)
        )
      )
      .orderBy(asc(t.decidedAt));

    return rows.map((r) => {
      if (r.status === 'rejected') return { localRequestId: r.localRequestId, status: 'rejected' };
      // An approval whose terminal row or locator is missing cannot be applied by the gateway; it
      // is still reported (never dropped), without a claim, and the gateway leaves it unacknowledged.
      if (!r.deviceId || !r.locatorToken) {
        return { localRequestId: r.localRequestId, status: 'approved' };
      }
      return {
        localRequestId: r.localRequestId,
        status: 'approved',
        claim: {
          deviceId: r.deviceId,
          tenantId: r.tenantId!,
          locationId: r.locationId ?? null,
          deviceType: r.deviceType as 'pos' | 'kds',
          name: r.name!,
          kitchenStationId: r.kitchenStationId ?? null,
          locatorToken: r.locatorToken,
        },
      };
    });
  }

  /**
   * The gateway has stored these decisions locally. They stop being reported, and the plaintext
   * locator is cleared: from here on only its hash (devices.locator_hash) exists. Returns the ids
   * this call acknowledged: an id a could-not-apply report claimed first is not among them.
   */
  async acknowledgeDecisions(
    gateway: AuthenticatedGateway,
    localRequestIds: string[]
  ): Promise<string[]> {
    if (!localRequestIds.length) return [];
    const t = schema.terminalPairingRequests;
    const rows: Array<{ localRequestId: string }> = await this.db
      .update(t)
      .set({ acknowledgedAt: new Date(), pendingLocatorToken: null })
      .where(
        and(
          eq(t.gatewayDeviceId, gateway.id),
          eq(t.tenantId, gateway.tenantId),
          inArray(t.localRequestId, localRequestIds),
          inArray(t.status, ['approved', 'rejected']),
          isNull(t.acknowledgedAt)
        )
      )
      .returning({ localRequestId: t.localRequestId });
    return (rows ?? []).map((r) => r.localRequestId);
  }

  /**
   * The gateway could not apply these approvals, so nobody will ever hold their terminals. Left
   * alone, each row would stay 'approved' and unacknowledged with its locator in plaintext and
   * its terminal active, and a gateway with nothing pending never polls again. In ONE transaction,
   * per report:
   *   - the claim is a conditional UPDATE (approved, unapplied_at still NULL -> stamped), scoped
   *     to this gateway's own id
   *     AND tenant, its returned row checked. A 'not_applied' report also requires the decision to
   *     be unacknowledged, so it races the gateway's own acknowledge with exactly one winner (an
   *     acknowledged decision WAS applied). A 'lost' report is for a decision the gateway applied
   *     and acknowledged, whose credential a restart then lost before the device collected it;
   *   - the locator is cleared, so only its hash outlives the report;
   *   - the terminal is revoked with the same conditional UPDATE revoke() uses (tenant, parent
   *     gateway, not yet revoked), so an owner's revoke racing this one also has one winner and
   *     the loser changes nothing;
   *   - the audit log says what happened, naming the gateway as the actor.
   * A report that claims nothing (already acknowledged, decided otherwise, unknown, another
   * gateway's) changes nothing and is not an error: the gateway would only resend it forever.
   */
  async reportUnappliedDecisions(
    gateway: AuthenticatedGateway,
    reports: Array<{ localRequestId: string; reason: 'not_applied' | 'lost' }>
  ): Promise<{ unapplied: string[] }> {
    if (!reports.length) return { unapplied: [] };
    const t = schema.terminalPairingRequests;
    return this.db.transaction(async (tx: any) => {
      const now = new Date();
      const unapplied: string[] = [];
      for (const report of reports) {
        // Status stays 'approved' (the owner did approve); unapplied_at records that it never
        // took effect, and acknowledged_at is stamped so gatewayDecisions stops reporting it.
        const [claimed]: schema.TerminalPairingRequest[] = await tx
          .update(t)
          .set({
            unappliedAt: now,
            unappliedReason: report.reason,
            pendingLocatorToken: null,
            acknowledgedAt: sql`coalesce(${t.acknowledgedAt}, ${now})`,
          })
          .where(
            and(
              eq(t.gatewayDeviceId, gateway.id),
              eq(t.tenantId, gateway.tenantId),
              eq(t.localRequestId, report.localRequestId),
              eq(t.status, 'approved'),
              isNull(t.unappliedAt),
              ...(report.reason === 'not_applied' ? [isNull(t.acknowledgedAt)] : [])
            )
          )
          .returning();
        if (!claimed) continue;
        unapplied.push(claimed.localRequestId);

        const revoked: Array<{ id: string }> = claimed.terminalDeviceId
          ? await tx
              .update(schema.devices)
              .set({ status: 'revoked', revokedAt: now, updatedAt: now })
              .where(
                and(
                  eq(schema.devices.id, claimed.terminalDeviceId),
                  eq(schema.devices.tenantId, gateway.tenantId),
                  eq(schema.devices.parentDeviceId, gateway.id),
                  ne(schema.devices.status, 'revoked')
                )
              )
              .returning({ id: schema.devices.id })
          : [];

        await tx.insert(schema.auditLogs).values({
          tenantId: gateway.tenantId,
          actorType: 'device',
          actorId: gateway.id,
          action: 'device.request.unapplied',
          resourceType: 'terminal_pairing_request',
          resourceId: claimed.id,
          locationId: claimed.locationId,
          metadata: {
            gatewayDeviceId: gateway.id,
            terminalDeviceId: claimed.terminalDeviceId,
            reason: report.reason,
            terminalRevoked: revoked.length > 0,
          },
        });
      }
      return { unapplied };
    });
  }

  /**
   * A site gateway is an on-prem installation of Centralni admin (phase 2): ask the parent for
   * an installation and hand its activation code to the gateway, which activates itself with
   * it. tenants.id IS the parent's client id (spec §12), so the tenant goes in as the client.
   *
   * The device pairing never depends on this. When the parent cannot give a code the redeem
   * still succeeds and says why in `activationCodeError` (Serbian, for the gateway's page); the
   * gateway then stays hard-locked as "licenca nije aktivirana" -- it is never unlocked by
   * default. The code is a secret: returned once, never logged.
   */
  private async requestGatewayActivation(device: {
    tenantId: string;
    name?: string | null;
  }): Promise<
    Pick<RedeemResult, 'activationCode' | 'activationCodeExpiresAt' | 'activationCodeError'>
  > {
    if (!this.parentLink) {
      return {
        activationCodeError:
          'Veza sa Centralnim adminom nije podešena na serveru (CENTRAL_ADMIN_URL), pa licenca ne može da se aktivira.',
      };
    }
    try {
      const grant = await this.parentLink.requestInstallation(
        device.tenantId,
        device.name || 'Gateway'
      );
      return {
        activationCode: grant.activationCode,
        activationCodeExpiresAt: grant.activationCodeExpiresAt,
      };
    } catch (err) {
      // Names the failure kind only; never the code, never the service token.
      this.logger.warn(
        `Could not obtain an installation activation code for tenant ${device.tenantId}: ${(err as Error)?.name}`
      );
      if (err instanceof ParentRequestError) {
        return {
          activationCodeError: `Centralni admin je odbio zahtev za instalaciju: ${err.message}`,
        };
      }
      return {
        activationCodeError: `${(err as Error)?.message ?? 'Centralni admin nije dostupan'}. Aktivacioni kod nije dobijen.`,
      };
    }
  }

  private async claimPairingCode(data: RedeemPairingCodeDto) {
    // Hash the normalized form so a code typed as "k7qm-3xpa" matches the one stored for K7QM3XPA.
    const codeHash = sha256Hex(normalizeCode(data.code));

    return this.db.transaction(async (tx: any) => {
      const [pairingCode] = await tx
        .select()
        .from(schema.devicePairingCodes)
        .where(eq(schema.devicePairingCodes.codeHash, codeHash))
        .limit(1);

      if (!pairingCode) {
        throw new BadRequestException('Invalid pairing code');
      }
      // A gateway-issued grant never reveals its state here: used and expired answer like an
      // unknown code. (A live one is refused by the claiming UPDATE below.)
      const gatewayIssued = Boolean(pairingCode.authorityDeviceId);
      if (pairingCode.redeemedAt) {
        throw new BadRequestException(
          gatewayIssued ? 'Invalid pairing code' : 'Pairing code has already been used'
        );
      }
      if (new Date(pairingCode.expiresAt).getTime() <= Date.now()) {
        throw new BadRequestException(
          gatewayIssued ? 'Invalid pairing code' : 'Pairing code has expired'
        );
      }

      const plaintextCredential = generateCredential();
      const now = new Date();

      const [device] = await tx
        .insert(schema.devices)
        .values({
          id: crypto.randomUUID(),
          tenantId: pairingCode.tenantId,
          locationId: pairingCode.locationId,
          deviceType: pairingCode.deviceType,
          name: data.name,
          platform: data.platform ?? null,
          appVersion: data.appVersion ?? null,
          stationId: data.stationId ?? null,
          credentialHash: sha256Hex(plaintextCredential),
          status: 'active',
          registeredAt: now,
          lastSeenAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const claimed = await tx
        .update(schema.devicePairingCodes)
        .set({ redeemedAt: now, redeemedDeviceId: device.id })
        .where(
          and(
            eq(schema.devicePairingCodes.id, pairingCode.id),
            isNull(schema.devicePairingCodes.redeemedAt),
            // A grant once issued for a gateway's till or kitchen screen (before those were
            // added by approval only) must never be spent here: this public route mints a
            // CREDENTIALED device, which such a grant never authorised. Grants like that are no
            // longer issued, but rows issued before that may still be live for their TTL. The
            // predicate is in the UPDATE that decides, so no interleaving can skip it.
            isNull(schema.devicePairingCodes.authorityDeviceId),
            // Re-link guard: an installation that already belongs to a restaurant must not take
            // a code issued for another one. Same place, same reason: a refusal leaves the code
            // unclaimed and the device insert above rolls back.
            data.expectedTenantId
              ? eq(schema.devicePairingCodes.tenantId, data.expectedTenantId)
              : undefined,
            // Announcement binding: a code the wizard located through an announcement can only be
            // redeemed by the gateway presenting THAT announcement's id and secret. Codes never
            // located this way (located_announce_id IS NULL) behave as before. In the UPDATE, so a
            // gateway that merely heard the code cannot slip in between a check and the claim.
            // A code locate offered to a browser needs a recorded pick: located_at without
            // located_announce_id is refused here, even for a gateway holding a valid secret.
            or(
              isNull(schema.devicePairingCodes.locatedAt),
              isNotNull(schema.devicePairingCodes.locatedAnnounceId)
            ),
            data.announceId && data.announceSecret
              ? or(
                  isNull(schema.devicePairingCodes.locatedAnnounceId),
                  and(
                    eq(schema.devicePairingCodes.locatedAnnounceId, data.announceId),
                    sql`exists (select 1 from ${schema.gatewayAnnouncements}
                          where ${schema.gatewayAnnouncements.announceId} = ${data.announceId}
                            and ${schema.gatewayAnnouncements.secretHash} = ${sha256Hex(data.announceSecret)})`
                  )
                )
              : isNull(schema.devicePairingCodes.locatedAnnounceId)
          )
        )
        .returning({ id: schema.devicePairingCodes.id });

      if (!claimed.length) {
        // Nothing was claimed and the transaction rolls back (the device insert above is undone
        // with it). The row read above only picks the honest reason; it decided nothing.
        if (pairingCode.authorityDeviceId) {
          // Same answer as an unknown code: this route must not confirm that a gateway's grant exists.
          throw new BadRequestException('Invalid pairing code');
        }
        if (data.expectedTenantId && pairingCode.tenantId !== data.expectedTenantId) {
          throw new BadRequestException({
            code: 'TENANT_MISMATCH',
            message: 'Ovaj kod je za drugi lokal; gateway ima neposlate račune svog lokala.',
          });
        }
        if (pairingCode.locatedAnnounceId || pairingCode.locatedAt) {
          // Only reached with a live, unredeemed code (checked above), so the binding is what
          // refused it unless a concurrent redemption won; that one is told apart by a fresh read.
          const [fresh] = await tx
            .select({ redeemedAt: schema.devicePairingCodes.redeemedAt })
            .from(schema.devicePairingCodes)
            .where(eq(schema.devicePairingCodes.id, pairingCode.id))
            .limit(1);
          if (!fresh?.redeemedAt) {
            throw new BadRequestException({
              code: 'GATEWAY_MISMATCH',
              // The gateway's setup page tells the two apart: NOT_PICKED is a wait (the owner has
              // not picked a gateway in the wizard yet, so it retries), OTHER_GATEWAY a verdict.
              kind: pairingCode.locatedAnnounceId ? 'OTHER_GATEWAY' : 'NOT_PICKED',
              message: pairingCode.locatedAnnounceId
                ? 'Ovaj kod je vezan za drugi gateway od onog koji je izabran u čarobnjaku.'
                : 'Gateway za ovaj kod nije izabran u čarobnjaku.',
            });
          }
        }
        // Lost the race to a concurrent redemption of the same code.
        throw new BadRequestException('Pairing code has already been used');
      }

      if (pairingCode.locatedAnnounceId) {
        // The announcement has done its job; its secret must not stay usable.
        await tx
          .delete(schema.gatewayAnnouncements)
          .where(eq(schema.gatewayAnnouncements.announceId, pairingCode.locatedAnnounceId));
      }

      // The route is skipped by the audit interceptor: its response holds the device's long-lived
      // credential. Written after the claim, in the same transaction, so a lost race leaves no
      // entry. The actor is the new device; the tenant is the code row's, never a client value.
      await tx.insert(schema.auditLogs).values({
        tenantId: pairingCode.tenantId,
        actorType: 'device',
        actorId: device.id,
        action: 'device.pairing_code.redeem',
        resourceType: 'device',
        resourceId: device.id,
        locationId: device.locationId ?? null,
        metadata: { deviceType: device.deviceType, pairingCodeId: pairingCode.id },
      });

      return {
        deviceId: device.id,
        credential: plaintextCredential,
        device: toPublicDevice(device),
      };
    });
  }

  /**
   * Authenticates any device by its own credential for the SkipAuth routes (heartbeat, update
   * channel). The credential is checked BEFORE the status: a revoked device that presents the
   * right credential is told so (DEVICE_REVOKED, so the gateway can stop instead of retrying
   * forever), while anyone who merely knows a device id gets the one uniform 401 and cannot tell
   * a revoked id from an unknown one. Unknown, credential-less (terminal rows: the gateway
   * vouches for them) and wrong-credential cases are all that same 401.
   */
  async authenticateDevice(id: string, credential: string): Promise<schema.Device> {
    const refuse = () => new UnauthorizedException('Invalid device credential');
    const device = await this.findByIdForCredentialAuth(id);
    if (!device || !device.credentialHash || typeof credential !== 'string' || !credential) {
      throw refuse();
    }
    const expected = Buffer.from(device.credentialHash, 'hex');
    const provided = Buffer.from(sha256Hex(credential), 'hex');
    if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
      throw refuse();
    }
    if (device.status === 'revoked') {
      throw new UnauthorizedException({ code: 'DEVICE_REVOKED', message: 'Device is revoked' });
    }
    return device;
  }

  /** Authenticate, then record the heartbeat. */
  async heartbeat(id: string, data: DeviceHeartbeatDto): Promise<HeartbeatResult> {
    return this.recordHeartbeat(await this.authenticateDevice(id, data.credential), data);
  }

  /**
   * Device heartbeat for an already authenticated device. Refreshes `devices.last_seen_at` so the
   * server can derive a real ONLINE/OFFLINE status. A site gateway also reports on this call
   * (its LAN addresses, the terminals it has seen) and is told what the cloud wants it to know
   * (revoked terminals, how soon to call again); see recordGatewayHeartbeat.
   */
  async recordHeartbeat(device: schema.Device, data: DeviceHeartbeatDto): Promise<HeartbeatResult> {
    if (device.deviceType === 'site_gateway') {
      return this.recordGatewayHeartbeat(device, data);
    }
    const now = new Date();
    const [updated] = await this.db
      .update(schema.devices)
      .set({ lastSeenAt: now, updatedAt: now })
      .where(eq(schema.devices.id, device.id))
      .returning();
    return {
      deviceId: device.id,
      lastSeenAt: updated?.lastSeenAt ?? now,
      nextHeartbeatSec: IDLE_HEARTBEAT_SEC,
      revokedTerminalIds: [],
      linkedOfflineTerminalIds: [],
    };
  }

  /**
   * Everything a gateway heartbeat does runs in one transaction, so a "connect" claim can never
   * outlive a rolled-back terminal update, and every statement is scoped to the gateway's own
   * tenant (taken from its stored row) AND to its own children: the terminal ids in the body are
   * a claim by the gateway, not authorization.
   */
  private async recordGatewayHeartbeat(
    gateway: schema.Device,
    data: DeviceHeartbeatDto
  ): Promise<HeartbeatResult> {
    const tenantId = gateway.tenantId;
    return this.db.transaction(async (tx: any) => {
      const now = new Date();

      // lan_urls feeds the address the wizard sends an operator's browser to, so only private
      // http(s) origins are kept (the same rule as an announcement). An address that fails it is
      // dropped; if nothing survives, the stored list is left alone rather than emptied by a
      // report the gateway may simply have got wrong.
      const lanUrls = (data.lanUrls ?? []).flatMap((u) => {
        try {
          return [normalizeLanUrl(u)];
        } catch {
          return [];
        }
      });
      const gatewaySet: Record<string, unknown> = { lastSeenAt: now, updatedAt: now };
      if (lanUrls.length) gatewaySet.lanUrls = [...new Set(lanUrls)];
      if (data.appVersion) gatewaySet.appVersion = data.appVersion;
      if (data.legacyTerminalCount !== undefined) {
        gatewaySet.legacyTerminalCount = data.legacyTerminalCount;
      }
      const [updated] = await tx
        .update(schema.devices)
        .set(gatewaySet)
        .where(and(eq(schema.devices.id, gateway.id), eq(schema.devices.tenantId, tenantId)))
        .returning();

      // One entry per terminal id; if the gateway repeats an id the latest report wins.
      const reports = new Map<string, HeartbeatTerminalDto>();
      for (const t of data.terminals ?? []) {
        const prev = reports.get(t.id);
        if (!prev || toMillis(t.lastSeenAt) >= toMillis(prev.lastSeenAt)) reports.set(t.id, t);
      }

      // A terminal paired while the cloud was unreachable is new to the cloud. DO NOTHING on the
      // id: a known id (of this or ANY tenant) is never overwritten or re-parented here.
      const offline = [
        ...new Map(
          (data.terminals ?? []).filter((t) => t.offlinePaired).map((t) => [t.id, t])
        ).values(),
      ];
      if (offline.length) {
        const inserted: Array<{ id: string }> = await tx
          .insert(schema.devices)
          .values(
            offline.map((t) => ({
              id: t.id,
              tenantId,
              locationId: gateway.locationId,
              deviceType: t.offlinePaired!.deviceType,
              name: t.offlinePaired!.name.trim() || 'Uređaj',
              appVersion: t.appVersion ?? null,
              credentialHash: null,
              parentDeviceId: gateway.id,
              pairedOffline: true,
              status: 'active' as const,
              registeredAt: now,
              createdAt: now,
              updatedAt: now,
            }))
          )
          .onConflictDoNothing({ target: schema.devices.id })
          .returning({ id: schema.devices.id });
        await this.auditOfflineApprovals(
          tx,
          gateway,
          offline.filter((t) => (inserted ?? []).some((r) => r.id === t.id))
        );
      }

      // Read back AFTER the insert instead of trusting it: DO NOTHING says nothing about who holds
      // the id, so ownership is whatever the row says now. The id stays listed on every later beat
      // so a gateway that missed the answer still gets it.
      const linkedOfflineTerminalIds: string[] = offline.length
        ? (
            await tx
              .select({ id: schema.devices.id })
              .from(schema.devices)
              .where(
                and(
                  inArray(
                    schema.devices.id,
                    offline.map((t) => t.id)
                  ),
                  eq(schema.devices.tenantId, tenantId),
                  eq(schema.devices.parentDeviceId, gateway.id),
                  eq(schema.devices.pairedOffline, true),
                  eq(schema.devices.status, 'active')
                )
              )
          ).map((r: { id: string }) => r.id)
        : [];

      const advanced = await this.applyTerminalReports(tx, gateway, [...reports.values()]);

      // Evidence for the "connect" onboarding step: a terminal of this gateway that the owner
      // approved through it has been heard from by the cloud AFTER the approval. Both timestamps
      // are the cloud's own clock (the gateway's clock is never compared with it), and
      // last_seen_at only moves on a report that advanced. Nothing is claimed on a guess.
      //
      // Only a cloud approval counts. A terminal a manager approved on a till while offline is
      // registered by the very heartbeat that first reports it, so "heard after it was added"
      // would compare two instants of one request; such a restaurant completes the step with the
      // next terminal it approves in Povezivanje restorana, the step's own flow.
      if (advanced.length && this.onboarding) {
        const r = schema.terminalPairingRequests;
        const [evidence] = await tx
          .select({ id: r.id })
          .from(r)
          .innerJoin(schema.devices, eq(schema.devices.id, r.terminalDeviceId))
          .where(
            and(
              eq(r.tenantId, tenantId),
              eq(r.gatewayDeviceId, gateway.id),
              eq(r.status, 'approved'),
              eq(schema.devices.tenantId, tenantId),
              eq(schema.devices.parentDeviceId, gateway.id),
              inArray(schema.devices.id, advanced),
              sql`${schema.devices.lastSeenAt} > ${r.decidedAt}`
            )
          )
          .limit(1);
        if (evidence) {
          await this.onboarding.claimStep(tx, tenantId, 'connect', 'done', gateway.id);
        }
      }

      const revoked = await tx
        .select({ id: schema.devices.id })
        .from(schema.devices)
        .where(
          and(
            eq(schema.devices.tenantId, tenantId),
            eq(schema.devices.parentDeviceId, gateway.id),
            eq(schema.devices.status, 'revoked'),
            // A gateway applies a revocation on the next beat it delivers; a week covers any
            // outage worth waiting out, and without a bound the answer grows with every removal.
            gt(schema.devices.revokedAt, new Date(now.getTime() - REVOCATION_LOOKBACK_MS))
          )
        );

      return {
        deviceId: gateway.id,
        lastSeenAt: updated?.lastSeenAt ?? now,
        nextHeartbeatSec: IDLE_HEARTBEAT_SEC,
        revokedTerminalIds: revoked.map((r: { id: string }) => r.id),
        linkedOfflineTerminalIds,
      };
    });
  }

  /**
   * An approval a manager gave on a till while the cloud was unreachable reaches the cloud only
   * here, with the terminal's first heartbeat; it is audited like an approval in the cloud
   * (device.request.approve), naming the approver. Only for terminals THIS beat registered (a
   * terminal reported again on a later beat was audited the first time).
   *
   * The approver id comes from the gateway, which took it from an employee assertion it verified
   * (cloud-issued, so the id is the cloud's own). It is still only a lookup key here: resolved
   * inside this tenant, an id that names nobody of this tenant is never recorded as the actor --
   * the gateway is, with the reported id kept as data. Pre-v22 gateways report no approver; the
   * gateway is then the actor and the entry says the approver is unknown.
   */
  private async auditOfflineApprovals(
    tx: any,
    gateway: schema.Device,
    registered: HeartbeatTerminalDto[]
  ): Promise<void> {
    if (!registered.length) return;
    const reportedIds = [
      ...new Set(registered.flatMap((t) => t.offlinePaired?.approvedByEmployeeId ?? [])),
    ];
    const known = new Set<string>(
      reportedIds.length
        ? (
            await tx
              .select({ id: schema.employees.id })
              .from(schema.employees)
              .where(
                and(
                  inArray(schema.employees.id, reportedIds),
                  eq(schema.employees.tenantId, gateway.tenantId)
                )
              )
          ).map((r: { id: string }) => r.id)
        : []
    );
    await tx.insert(schema.auditLogs).values(
      registered.map((t) => {
        const reported = t.offlinePaired?.approvedByEmployeeId ?? null;
        const approver = reported && known.has(reported) ? reported : null;
        return {
          tenantId: gateway.tenantId,
          actorType: approver ? ('employee' as const) : ('device' as const),
          actorId: approver ?? gateway.id,
          action: 'device.request.approve',
          resourceType: 'device',
          resourceId: t.id,
          locationId: gateway.locationId,
          after: {
            terminalDeviceId: t.id,
            deviceType: t.offlinePaired!.deviceType,
            name: t.offlinePaired!.name.trim() || 'Uređaj',
          },
          metadata: {
            gatewayDeviceId: gateway.id,
            offline: true,
            approvedByEmployeeId: approver,
            ...(reported && !approver ? { reportedApproverUnknown: reported } : {}),
          },
        };
      })
    );
  }

  /**
   * Applies the terminals' reports and returns the ids whose report ADVANCED. The WHERE is the
   * whole rule: the row must be an active child of this gateway in this tenant, and the report
   * must be newer than the last one accepted (gateway time vs gateway time). A report that did
   * not advance, or carries no time, changes nothing. last_seen_at is set from the cloud clock.
   */
  private async applyTerminalReports(
    tx: any,
    gateway: schema.Device,
    reports: HeartbeatTerminalDto[]
  ): Promise<string[]> {
    const rows = reports.flatMap((t) => {
      const at = t.lastSeenAt ? new Date(t.lastSeenAt) : null;
      if (!at || Number.isNaN(at.getTime())) return [];
      return [
        sql`(${t.id}::uuid, ${at.toISOString()}::timestamptz, ${t.appVersion ?? null}::text)`,
      ];
    });
    if (!rows.length) return [];
    const result: any = await tx.execute(sql`
      UPDATE devices AS d
         SET gateway_seen_at = v.reported,
             last_seen_at = now(),
             updated_at = now(),
             app_version = COALESCE(v.app_version, d.app_version)
        FROM (VALUES ${sql.join(rows, sql`, `)}) AS v(id, reported, app_version)
       WHERE d.id = v.id
         AND d.parent_device_id = ${gateway.id}
         AND d.tenant_id = ${gateway.tenantId}
         AND d.status = 'active'
         AND v.reported IS NOT NULL
         AND (d.gateway_seen_at IS NULL OR d.gateway_seen_at < v.reported)
      RETURNING d.id`);
    return (result.rows ?? result).map((r: { id: string }) => r.id);
  }

  /**
   * ADR-0021 — device-credential-authenticated read of "what channel am I on,
   * what's the latest version for it". A Site Gateway has only its pairing-issued
   * device credential, so this route authenticates with it rather than with
   * any operator session. Same credential-then-status order as heartbeat().
   */
  async getUpdateChannel(id: string, credential: string) {
    const device = await this.authenticateDevice(id, credential);

    const [versionRow] = await this.db
      .select({ latestVersion: schema.deviceUpdateChannelVersions.latestVersion })
      .from(schema.deviceUpdateChannelVersions)
      .where(eq(schema.deviceUpdateChannelVersions.channel, device.updateChannel))
      .limit(1);

    return {
      channel: device.updateChannel,
      latestVersion: versionRow?.latestVersion ?? null,
    };
  }

  /**
   * `tenantId`, when supplied, scopes the revoke to devices owned by that
   * tenant — without it, `findById(id)` resolves by id alone, so an admin
   * authorized (via settings.manage) only within their OWN tenant could revoke
   * a device belonging to a different tenant. A cross-tenant miss looks
   * identical to "device does not exist" (NotFoundException), matching the
   * OrderService `ensureOrder`/`getOrderDetail` convention.
   */
  async revoke(id: string, tenantId: string) {
    // The claim is the conditional UPDATE itself (tenant and "not yet revoked" in the WHERE, the
    // returned row checked), so two concurrent revokes cannot both believe they did it and the
    // revoked_at of the winner is never overwritten.
    //
    // A terminal has no credential of its own: the gateway vouches for it. Revoking the gateway
    // therefore takes its terminals with it in the same transaction, or they would stay 'active'
    // under a parent that can no longer vouch. The cascade carries the tenant too, because
    // parent_device_id is a plain foreign key and says nothing about tenants.
    return this.db.transaction(async (tx: any) => {
      const now = new Date();
      const cascade = () =>
        tx
          .update(schema.devices)
          .set({ status: 'revoked', revokedAt: now, updatedAt: now })
          .where(
            and(
              eq(schema.devices.parentDeviceId, id),
              eq(schema.devices.tenantId, tenantId),
              ne(schema.devices.status, 'revoked')
            )
          );

      const [claimed] = await tx
        .update(schema.devices)
        .set({ status: 'revoked', revokedAt: now, updatedAt: now })
        .where(
          and(
            eq(schema.devices.id, id),
            eq(schema.devices.tenantId, tenantId),
            ne(schema.devices.status, 'revoked')
          )
        )
        .returning();
      if (claimed) {
        if (claimed.deviceType === 'site_gateway') await cascade();
        return toPublicDevice(claimed);
      }

      // Nothing was claimed: the device is unknown, belongs to another tenant (both are the same
      // 404), or is already revoked. This read only picks which; it decides nothing.
      const [existing] = await tx
        .select()
        .from(schema.devices)
        .where(and(eq(schema.devices.id, id), eq(schema.devices.tenantId, tenantId)))
        .limit(1);
      if (!existing) {
        throw new NotFoundException('Device not found');
      }
      // A second revoke answers with the already-revoked device and changes nothing. A revoked
      // gateway still runs the cascade, which completes a half-finished earlier revoke.
      if (existing.deviceType === 'site_gateway') await cascade();
      return toPublicDevice(existing);
    });
  }

  /**
   * "Zameni gateway": revokes EVERY active gateway of the named gateway's location, with their
   * terminals, not only the one the wizard shows. The status read lists only the newest active
   * gateway, so an older one that is somehow still active would otherwise survive a replacement
   * unseen and keep vouching for its terminals. A plain revoke stays per device.
   *
   * The location comes from the named gateway's own tenant-scoped row, never from the client. Each
   * revoke is the same conditional UPDATE as revoke(), inside one transaction.
   */
  async replaceGateway(
    id: string,
    tenantId: string
  ): Promise<{ revokedGatewayIds: string[]; revokedTerminalIds: string[] }> {
    return this.db.transaction(async (tx: any) => {
      const [named] = await tx
        .select({ locationId: schema.devices.locationId })
        .from(schema.devices)
        .where(
          and(
            eq(schema.devices.id, id),
            eq(schema.devices.tenantId, tenantId),
            eq(schema.devices.deviceType, 'site_gateway')
          )
        )
        .limit(1);
      if (!named) throw new NotFoundException('Device not found');

      const now = new Date();
      // The named gateway itself always (even with no location), plus every active gateway of
      // its location in this tenant.
      const gateways: Array<{ id: string }> = await tx
        .update(schema.devices)
        .set({ status: 'revoked', revokedAt: now, updatedAt: now })
        .where(
          and(
            eq(schema.devices.tenantId, tenantId),
            eq(schema.devices.deviceType, 'site_gateway'),
            ne(schema.devices.status, 'revoked'),
            named.locationId
              ? or(eq(schema.devices.id, id), eq(schema.devices.locationId, named.locationId))
              : eq(schema.devices.id, id)
          )
        )
        .returning({ id: schema.devices.id });
      // The named one too when it was already revoked: that completes a half-finished cascade.
      const parents = [...new Set([id, ...gateways.map((g) => g.id)])];
      const terminals: Array<{ id: string }> = await tx
        .update(schema.devices)
        .set({ status: 'revoked', revokedAt: now, updatedAt: now })
        .where(
          and(
            inArray(schema.devices.parentDeviceId, parents),
            eq(schema.devices.tenantId, tenantId),
            ne(schema.devices.status, 'revoked')
          )
        )
        .returning({ id: schema.devices.id });
      return {
        revokedGatewayIds: gateways.map((g) => g.id),
        revokedTerminalIds: terminals.map((t) => t.id),
      };
    });
  }

  /**
   * What the connect wizard shows for one location: its gateway and the terminals behind it
   * (devices waiting for approval are listed by listTerminalRequests). Every statement filters on
   * the authenticated tenant; a
   * location of another tenant gets the same empty answer as an unknown one.
   */
  async locationStatus(tenantId: string, locationId: string | undefined): Promise<LocationStatus> {
    const empty: LocationStatus = { gateway: null, terminals: [], legacyTerminalCount: 0 };
    if (!locationId || !UUID_RE.test(locationId)) return empty;

    const [location] = await this.db
      .select({ id: schema.locations.id })
      .from(schema.locations)
      .where(and(eq(schema.locations.id, locationId), eq(schema.locations.tenantId, tenantId)))
      .limit(1);
    if (!location) return empty;

    const now = new Date();
    const rows: {
      device: schema.Device;
      redeemedAt: Date | null;
      stationName: string | null;
    }[] = await this.db
      .select({
        device: schema.devices,
        redeemedAt: schema.devicePairingCodes.redeemedAt,
        stationName: schema.kitchenStations.name,
      })
      .from(schema.devices)
      .leftJoin(
        schema.devicePairingCodes,
        and(
          eq(schema.devicePairingCodes.redeemedDeviceId, schema.devices.id),
          eq(schema.devicePairingCodes.tenantId, tenantId)
        )
      )
      .leftJoin(
        schema.kitchenStations,
        and(
          eq(schema.kitchenStations.id, schema.devices.kitchenStationId),
          eq(schema.kitchenStations.tenantId, tenantId)
        )
      )
      .where(
        and(
          eq(schema.devices.tenantId, tenantId),
          eq(schema.devices.locationId, locationId),
          eq(schema.devices.status, 'active'),
          inArray(schema.devices.deviceType, ['site_gateway', ...TERMINAL_TYPES])
        )
      )
      .orderBy(asc(schema.devices.registeredAt));

    const summarize = (r: (typeof rows)[number]): DeviceSummary => ({
      id: r.device.id,
      name: r.device.name,
      deviceType: r.device.deviceType,
      status: linkStatusOf(
        r.device.lastSeenAt ? new Date(r.device.lastSeenAt) : null,
        r.redeemedAt ? new Date(r.redeemedAt) : null,
        now
      ),
      lastSeenAt: r.device.lastSeenAt ? new Date(r.device.lastSeenAt).toISOString() : null,
      stationName: r.stationName ?? null,
      pairedOffline: r.device.pairedOffline,
    });

    // The newest active gateway is the location's gateway; an older one that is somehow still
    // active is not shown as a second one.
    const gatewayRow = rows.filter((r) => r.device.deviceType === 'site_gateway').pop();
    const terminals = rows.filter((r) => r.device.deviceType !== 'site_gateway').map(summarize);

    return {
      gateway: gatewayRow
        ? { ...summarize(gatewayRow), lanUrls: gatewayRow.device.lanUrls ?? [] }
        : null,
      terminals,
      legacyTerminalCount: gatewayRow?.device.legacyTerminalCount ?? 0,
    };
  }

  /**
   * `tenantId`, when supplied, restricts the lookup to devices owned by that
   * tenant (same IDOR-safety convention as `OrderService.ensureOrder`) —
   * callers with an authenticated tenant context (e.g. the controller) should
   * always pass it; internal/device-credential-authenticated callers that
   * intentionally look up by id alone (e.g. `heartbeat`) may omit it.
   */
  async findById(id: string, tenantId: string): Promise<schema.Device | undefined> {
    const [device] = await this.db
      .select()
      .from(schema.devices)
      .where(and(eq(schema.devices.id, id), eq(schema.devices.tenantId, tenantId)))
      .limit(1);
    return device;
  }

  /**
   * Unscoped lookup for credential-authenticated device flows that need to
   * discover the tenant. This must never be called from an HTTP handler.
   */
  async findByIdForCredentialAuth(id: string): Promise<schema.Device | undefined> {
    const [device] = await this.db
      .select()
      .from(schema.devices)
      .where(eq(schema.devices.id, id))
      .limit(1);
    return device;
  }

  async findByIdPublic(id: string, tenantId: string) {
    const device = await this.findById(id, tenantId);
    if (!device) {
      throw new NotFoundException('Device not found');
    }
    return toPublicDevice(device);
  }

  async findByTenant(tenantId: string) {
    const rows = await this.db
      .select()
      .from(schema.devices)
      .where(eq(schema.devices.tenantId, tenantId));
    return rows.map(toPublicDevice);
  }
}
