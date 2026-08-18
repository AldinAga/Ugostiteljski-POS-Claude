import { BadRequestException, Inject, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import * as schema from '../../database/schema';
import { and, eq } from 'drizzle-orm';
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
        .where(and(eq(schema.locations.id, data.locationId), eq(schema.locations.tenantId, data.tenantId)))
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

  async redeemPairingCode(data: RedeemPairingCodeDto) {
    const codeHash = sha256Hex(data.code);
    const [pairingCode] = await this.db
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

    const [device] = await this.db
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

    await this.db
      .update(schema.devicePairingCodes)
      .set({ redeemedAt: now, redeemedDeviceId: device.id })
      .where(eq(schema.devicePairingCodes.id, pairingCode.id));

    return {
      deviceId: device.id,
      credential: plaintextCredential,
      device: toPublicDevice(device),
    };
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
    const device = await this.findById(id);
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

    return { deviceId: id, lastSeenAt: (updated?.lastSeenAt ?? now) };
  }

  async revoke(id: string) {
    const device = await this.findById(id);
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

  async findById(id: string): Promise<schema.Device | undefined> {
    const [device] = await this.db.select().from(schema.devices).where(eq(schema.devices.id, id)).limit(1);
    return device;
  }

  async findByIdPublic(id: string) {
    const device = await this.findById(id);
    if (!device) {
      throw new NotFoundException('Device not found');
    }
    return toPublicDevice(device);
  }

  async findByTenant(tenantId: string) {
    const rows = await this.db.select().from(schema.devices).where(eq(schema.devices.tenantId, tenantId));
    return rows.map(toPublicDevice);
  }
}
