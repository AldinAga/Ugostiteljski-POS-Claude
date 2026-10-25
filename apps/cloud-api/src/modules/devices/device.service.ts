import {
  BadRequestException,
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
import { and, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import {
  ClaimTerminalGrantDto,
  GeneratePairingCodeDto,
  RedeemPairingCodeDto,
  DeviceHeartbeatDto,
} from './device.dto';
import type { AuthenticatedGateway } from './gateway-device-auth.guard';
import { ParentLinkClient } from '../parent-link/parent-link.client';
import { ParentRequestError } from '../parent-link/parent-link.errors';

const CREDENTIAL_BYTES = 32;

/** Terminals that run behind a site gateway; the gateway vouches for them. */
const GATEWAY_BOUND_TYPES: ReadonlyArray<string> = ['pos', 'kds'];

const TERMINAL_TYPES = ['pos', 'kds'] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const GATEWAY_NOT_FOUND = 'Gateway nije pronađen za ovaj lokal.';
const STATION_NOT_FOUND = 'Stanica ne pripada ovom lokalu.';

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
}

@Injectable()
export class DeviceService {
  private readonly logger = new Logger(DeviceService.name);

  constructor(
    @Inject('DRIZZLE_DB') private db: any,
    // Null when CENTRAL_ADMIN_URL / CENTRAL_ADMIN_SERVICE_TOKEN are not set (ParentLinkModule).
    @Optional()
    @Inject(ParentLinkClient)
    private readonly parentLink: ParentLinkClient | null = null
  ) {}

  async generatePairingCode(data: GeneratePairingCodeInput, createdByEmployeeId?: string) {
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

    const gatewayBound = GATEWAY_BOUND_TYPES.includes(data.deviceType);
    if (!gatewayBound && data.gatewayDeviceId) {
      throw new BadRequestException(GATEWAY_NOT_FOUND);
    }
    if (data.kitchenStationId && data.deviceType !== 'kds') {
      throw new BadRequestException(STATION_NOT_FOUND);
    }

    // The foreign keys on device_pairing_codes (authority, station) do not look at tenants, and
    // both ids come from the client, so they are only lookup keys here: each is resolved with the
    // authenticated tenant (and location) in the predicate, or the request is refused. This is
    // read-only validation; the redeem claim is the write guard.
    let authorityDeviceId: string | null = null;
    if (gatewayBound) {
      if (!data.gatewayDeviceId || !data.locationId) {
        throw new BadRequestException(GATEWAY_NOT_FOUND);
      }
      const [gateway] = await this.db
        .select({ id: schema.devices.id })
        .from(schema.devices)
        .where(
          and(
            eq(schema.devices.id, data.gatewayDeviceId),
            eq(schema.devices.tenantId, data.tenantId),
            eq(schema.devices.locationId, data.locationId),
            eq(schema.devices.deviceType, 'site_gateway'),
            eq(schema.devices.status, 'active')
          )
        )
        .limit(1);
      if (!gateway) {
        throw new BadRequestException(GATEWAY_NOT_FOUND);
      }
      authorityDeviceId = gateway.id;
    }

    let kitchenStationId: string | null = null;
    if (data.kitchenStationId) {
      if (!data.locationId) {
        throw new BadRequestException(STATION_NOT_FOUND);
      }
      const [station] = await this.db
        .select({ id: schema.kitchenStations.id })
        .from(schema.kitchenStations)
        .where(
          and(
            eq(schema.kitchenStations.id, data.kitchenStationId),
            eq(schema.kitchenStations.tenantId, data.tenantId),
            eq(schema.kitchenStations.locationId, data.locationId)
          )
        )
        .limit(1);
      if (!station) {
        throw new BadRequestException(STATION_NOT_FOUND);
      }
      kitchenStationId = station.id;
    }

    const plaintextCode = generatePairingCode();
    const expiresAt = new Date(Date.now() + PAIRING_CODE_TTL_MS);

    const [row] = await this.db
      .insert(schema.devicePairingCodes)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
        locationId: data.locationId ?? null,
        deviceType: data.deviceType,
        codeHash: sha256Hex(plaintextCode),
        createdByEmployeeId: createdByEmployeeId ?? null,
        authorityDeviceId,
        kitchenStationId,
        displayName: data.displayName?.trim() || null,
        expiresAt,
        createdAt: new Date(),
      })
      .returning();

    return {
      pairingCodeId: row.id,
      code: plaintextCode,
      displayCode: formatCode(plaintextCode),
      deviceType: row.deviceType,
      expiresAt: row.expiresAt,
    };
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
    return { ...paired, ...(await this.requestGatewayActivation(paired.device)) };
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
    const refuse = () => new UnauthorizedException('Invalid device credential');
    if (
      typeof id !== 'string' ||
      !UUID_RE.test(id) ||
      typeof credential !== 'string' ||
      !credential
    ) {
      throw refuse();
    }
    const device = await this.findByIdForCredentialAuth(id);
    if (
      !device ||
      device.status !== 'active' ||
      device.deviceType !== 'site_gateway' ||
      !device.credentialHash
    ) {
      throw refuse();
    }
    const expected = Buffer.from(device.credentialHash, 'hex');
    const provided = Buffer.from(sha256Hex(credential), 'hex');
    if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
      throw refuse();
    }
    return { id: device.id, tenantId: device.tenantId, locationId: device.locationId };
  }

  /**
   * A site gateway claims the grant an operator typed on one of its terminals, and the terminal
   * becomes a child device of that gateway. This is the only place a pos/kds grant is spent.
   *
   * The claim is the conditional UPDATE: the grant is taken only if it is unused, unexpired, was
   * issued FOR THIS gateway and belongs to this gateway's tenant. Nothing is read first and then
   * written; when the UPDATE returns no row the grant is untouched, and a read-only lookup (same
   * transaction) only chooses the reason to give. A live grant that exists for some other
   * gateway, of this tenant or any other, answers CODE_OTHER_LOCATION so the operator knows the
   * code was typed on a till of a different restaurant; every other miss is INVALID_CODE and
   * does not reveal whether the code ever existed.
   */
  async claimTerminalGrant(
    gateway: AuthenticatedGateway,
    input: Pick<ClaimTerminalGrantDto, 'code' | 'name' | 'platform' | 'appVersion'>
  ): Promise<TerminalClaimResult> {
    const codeHash = sha256Hex(normalizeCode(input.code));

    return this.db.transaction(async (tx: any) => {
      const now = new Date();
      const [grant] = await tx
        .update(schema.devicePairingCodes)
        .set({ redeemedAt: now })
        .where(
          and(
            eq(schema.devicePairingCodes.codeHash, codeHash),
            isNull(schema.devicePairingCodes.redeemedAt),
            gt(schema.devicePairingCodes.expiresAt, now),
            eq(schema.devicePairingCodes.authorityDeviceId, gateway.id),
            eq(schema.devicePairingCodes.tenantId, gateway.tenantId),
            inArray(schema.devicePairingCodes.deviceType, [...TERMINAL_TYPES])
          )
        )
        .returning();

      if (!grant) {
        // Read-only and scoped to the gateway's own tenant: CODE_OTHER_LOCATION means "a live code
        // of YOUR restaurant for another location". A code of another tenant must look exactly like
        // a typo, or any authenticated gateway could probe which codes exist elsewhere. Nothing
        // about the row is returned, only which refusal.
        const [seen] = await tx
          .select({
            authorityDeviceId: schema.devicePairingCodes.authorityDeviceId,
            redeemedAt: schema.devicePairingCodes.redeemedAt,
            expiresAt: schema.devicePairingCodes.expiresAt,
          })
          .from(schema.devicePairingCodes)
          .where(
            and(
              eq(schema.devicePairingCodes.codeHash, codeHash),
              eq(schema.devicePairingCodes.tenantId, gateway.tenantId)
            )
          )
          .limit(1);
        const live = seen && !seen.redeemedAt && new Date(seen.expiresAt).getTime() > now.getTime();
        if (live && seen.authorityDeviceId) {
          throw new BadRequestException({
            code: 'CODE_OTHER_LOCATION',
            message: 'Ovaj kod je napravljen za drugi lokal.',
          });
        }
        throw new BadRequestException({
          code: 'INVALID_CODE',
          message: 'Kod nije ispravan ili je istekao.',
        });
      }

      const deviceType = grant.deviceType as 'pos' | 'kds';
      let name: string | null = grant.displayName?.trim() || input.name?.trim() || null;
      if (!name) {
        const [{ n }] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(schema.devices)
          .where(
            and(
              eq(schema.devices.tenantId, gateway.tenantId),
              eq(schema.devices.parentDeviceId, gateway.id),
              eq(schema.devices.deviceType, deviceType)
            )
          );
        name = `${deviceType === 'pos' ? 'Kasa' : 'Kuhinjski ekran'} ${n + 1}`;
      }

      // A terminal has no credential of its own; this token only lets the terminal find its
      // gateway again. Returned once, stored as a hash.
      const locatorToken = crypto.randomBytes(CREDENTIAL_BYTES).toString('hex');

      const [device] = await tx
        .insert(schema.devices)
        .values({
          id: crypto.randomUUID(),
          tenantId: grant.tenantId,
          locationId: grant.locationId,
          deviceType,
          name,
          platform: input.platform ?? null,
          appVersion: input.appVersion ?? null,
          credentialHash: null,
          parentDeviceId: gateway.id,
          kitchenStationId: grant.kitchenStationId,
          locatorHash: sha256Hex(locatorToken),
          status: 'active',
          registeredAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const linked = await tx
        .update(schema.devicePairingCodes)
        .set({ redeemedDeviceId: device.id })
        .where(
          and(
            eq(schema.devicePairingCodes.id, grant.id),
            eq(schema.devicePairingCodes.tenantId, gateway.tenantId)
          )
        )
        .returning({ id: schema.devicePairingCodes.id });
      if (!linked.length) {
        throw new BadRequestException({
          code: 'INVALID_CODE',
          message: 'Kod nije ispravan ili je istekao.',
        });
      }

      return {
        deviceId: device.id,
        deviceType,
        name: device.name,
        kitchenStationId: device.kitchenStationId ?? null,
        tenantId: device.tenantId,
        locationId: device.locationId ?? null,
        locatorToken,
      };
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
            // A grant a gateway issued (pos/kds) is the gateway's to claim, through
            // claimTerminalGrant. This public route mints a CREDENTIALED device, so letting it
            // redeem such a grant would bypass the gateway claim. The predicate is here, in the
            // UPDATE that decides, and not in the read above, so no interleaving can skip it.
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

      return {
        deviceId: device.id,
        credential: plaintextCredential,
        device: toPublicDevice(device),
      };
    });
  }

  /**
   * Device heartbeat — refreshes `devices.last_seen_at` so the server can derive a real
   * ONLINE/OFFLINE status instead of the "no heartbeat mechanism" placeholder. Authenticated
   * by the device's own credential (issued once at pairing-code redemption), not by device ID
   * alone — an unauthenticated `deviceId` would let any device spoof any other device's
   * heartbeat. Uses a constant-time comparison on the SHA-256 digests to avoid leaking
   * timing information about the stored hash.
   */
  async heartbeat(id: string, data: DeviceHeartbeatDto) {
    const device = await this.findByIdForCredentialAuth(id);
    if (!device) {
      // Unknown, revoked and credential-less devices all answer the same 401 as a wrong
      // credential, so the response never reveals whether a device id exists.
      throw new UnauthorizedException('Invalid device credential');
    }
    if (device.status === 'revoked') {
      throw new UnauthorizedException('Invalid device credential');
    }

    // A terminal row has no credential of its own (the gateway vouches for it). It must get the
    // same 401 as a wrong credential, and must never reach Buffer.from(null), which would be a
    // 500 that tells a prober the row exists.
    if (!device.credentialHash) {
      throw new UnauthorizedException('Invalid device credential');
    }

    const providedHash = sha256Hex(data.credential);
    const expected = Buffer.from(device.credentialHash, 'hex');
    const provided = Buffer.from(providedHash, 'hex');
    const credentialValid =
      expected.length === provided.length && crypto.timingSafeEqual(expected, provided);

    if (!credentialValid) {
      throw new UnauthorizedException('Invalid device credential');
    }

    const now = new Date();
    const [updated] = await this.db
      .update(schema.devices)
      .set({ lastSeenAt: now, updatedAt: now })
      .where(eq(schema.devices.id, id))
      .returning();

    return { deviceId: id, lastSeenAt: updated?.lastSeenAt ?? now };
  }

  /**
   * ADR-0021 — device-credential-authenticated read of "what channel am I on,
   * what's the latest version for it". A Site Gateway has only its pairing-issued
   * device credential, so this route authenticates with it rather than with
   * any operator session. Same credential-check shape as
   * heartbeat() above (this file has no extracted helper for it yet).
   */
  async getUpdateChannel(id: string, credential: string) {
    const device = await this.findByIdForCredentialAuth(id);
    if (!device) {
      // Unknown, revoked and credential-less devices all answer the same 401 as a wrong
      // credential, so the response never reveals whether a device id exists.
      throw new UnauthorizedException('Invalid device credential');
    }
    if (device.status === 'revoked') {
      throw new UnauthorizedException('Invalid device credential');
    }

    // A terminal row has no credential of its own (the gateway vouches for it). It must get the
    // same 401 as a wrong credential, and must never reach Buffer.from(null), which would be a
    // 500 that tells a prober the row exists.
    if (!device.credentialHash) {
      throw new UnauthorizedException('Invalid device credential');
    }

    const providedHash = sha256Hex(credential);
    const expected = Buffer.from(device.credentialHash, 'hex');
    const provided = Buffer.from(providedHash, 'hex');
    const credentialValid =
      expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
    if (!credentialValid) {
      throw new UnauthorizedException('Invalid device credential');
    }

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
    const device = await this.findById(id, tenantId);
    if (!device) {
      throw new NotFoundException('Device not found');
    }
    if (device.status === 'revoked') {
      return toPublicDevice(device); // idempotent
    }

    const [updated] = await this.db
      .update(schema.devices)
      .set({ status: 'revoked', revokedAt: new Date(), updatedAt: new Date() })
      .where(eq(schema.devices.id, id))
      .returning();

    return toPublicDevice(updated);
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
