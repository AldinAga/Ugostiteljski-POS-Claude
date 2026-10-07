import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import * as schema from '../../database/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { GeneratePairingCodeDto, RedeemPairingCodeDto, DeviceHeartbeatDto } from './device.dto';

const PAIRING_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes — short-lived per Phase 0 §33
// Human-typeable alphabet, ambiguous characters (0/O, 1/I) excluded.
const PAIRING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIRING_CODE_LENGTH = 10;
const CREDENTIAL_BYTES = 32;

/** SHA-256 hex digest — deterministic lookup hash for high-entropy random secrets
 * (pairing codes, device credentials). NOT for human-chosen passwords/PINs, which
 * use PasswordHasherService (Argon2id) elsewhere — see design doc §3 for rationale. */
function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function generatePairingCode(): string {
  let code = '';
  const bytes = crypto.randomBytes(PAIRING_CODE_LENGTH);
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) {
    code += PAIRING_CODE_ALPHABET[bytes[i] % PAIRING_CODE_ALPHABET.length];
  }
  return code;
}

function generateCredential(): string {
  return crypto.randomBytes(CREDENTIAL_BYTES).toString('hex');
}

/** Strips the credential/code hash before returning a device/pairing-code row to callers. */
function toPublicDevice(device: schema.Device) {
  const { credentialHash: _credentialHash, ...rest } = device;
  return rest;
}

@Injectable()
export class DeviceService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async generatePairingCode(data: GeneratePairingCodeDto, createdByEmployeeId?: string) {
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
        throw new BadRequestException('locationId does not belong to tenantId');
      }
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
        expiresAt,
        createdAt: new Date(),
      })
      .returning();

    return {
      pairingCodeId: row.id,
      code: plaintextCode,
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
  async redeemPairingCode(data: RedeemPairingCodeDto) {
    const codeHash = sha256Hex(data.code);

    return this.db.transaction(async (tx: any) => {
      const [pairingCode] = await tx
        .select()
        .from(schema.devicePairingCodes)
        .where(eq(schema.devicePairingCodes.codeHash, codeHash))
        .limit(1);

      if (!pairingCode) {
        throw new BadRequestException('Invalid pairing code');
      }
      if (pairingCode.redeemedAt) {
        throw new BadRequestException('Pairing code has already been used');
      }
      if (new Date(pairingCode.expiresAt).getTime() <= Date.now()) {
        throw new BadRequestException('Pairing code has expired');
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
            isNull(schema.devicePairingCodes.redeemedAt)
          )
        )
        .returning({ id: schema.devicePairingCodes.id });

      if (!claimed.length) {
        // Lost the race to a concurrent redemption of the same code — roll back
        // (the device insert above is undone with this transaction) and reject.
        throw new BadRequestException('Pairing code has already been used');
      }

      return {
        deviceId: device.id,
        credential: plaintextCredential,
        device: toPublicDevice(device),
      };
    });
  }

  /**
   * Device heartbeat — refreshes `devices.last_seen_at` so central-admin can derive a real
   * ONLINE/OFFLINE status instead of the "no heartbeat mechanism" placeholder. Authenticated
   * by the device's own credential (issued once at pairing-code redemption), not by device ID
   * alone — an unauthenticated `deviceId` would let any device spoof any other device's
   * heartbeat. Uses a constant-time comparison on the SHA-256 digests to avoid leaking
   * timing information about the stored hash.
   */
  async heartbeat(id: string, data: DeviceHeartbeatDto) {
    const device = await this.findByIdForCredentialAuth(id);
    if (!device) {
      throw new NotFoundException('Device not found');
    }
    if (device.status === 'revoked') {
      throw new UnauthorizedException('Device is revoked');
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
   * what's the latest version for it". Deliberately NOT the central-admin
   * `GET /central/devices/:id/update-channel` route (CentralDeviceService) —
   * that one sits behind CentralAuthGuard for OPERATORS; a Site Gateway has
   * only its pairing-issued device credential, never a central-admin JWT, so
   * it needs this device-facing counterpart. Same credential-check shape as
   * heartbeat() above (this file has no extracted helper for it yet).
   */
  async getUpdateChannel(id: string, credential: string) {
    const device = await this.findByIdForCredentialAuth(id);
    if (!device) {
      throw new NotFoundException('Device not found');
    }
    if (device.status === 'revoked') {
      throw new UnauthorizedException('Device is revoked');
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
