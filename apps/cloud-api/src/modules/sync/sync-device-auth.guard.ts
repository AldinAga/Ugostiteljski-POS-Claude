import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { DeviceService } from '../devices/device.service';

/** Device id of the Site Gateway delivering the event (the `devices.id` issued at pairing). */
export const SYNC_DEVICE_ID_HEADER = 'x-device-id';
/** Plaintext device credential issued once at pairing-code redemption. NEVER logged. */
export const SYNC_DEVICE_CREDENTIAL_HEADER = 'x-device-credential';

/** SHA-256 hex digest — same lookup-hash scheme DeviceService uses for the stored
 * `devices.credential_hash` (high-entropy random secret, not a human-chosen password). */
function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * Constant-time comparison of two hex digests. `crypto.timingSafeEqual` throws on
 * unequal-length buffers instead of returning false, so length is checked first —
 * mirrors SubscriptionWebhookSignatureService.timingSafeEqualHex.
 */
function timingSafeEqualHex(expectedHex: string, providedHex: string): boolean {
  const expected = Buffer.from(expectedHex, 'utf8');
  const provided = Buffer.from(providedHex, 'utf8');
  if (expected.length !== provided.length) return false;
  return crypto.timingSafeEqual(expected, provided);
}

/**
 * Authenticates `POST /sync/events` with the delivering Site Gateway's own device
 * credential — the SAME credential mechanism as `POST /devices/:id/heartbeat`
 * (issued once by DeviceService.redeemPairingCode, stored only as a SHA-256 digest
 * in `devices.credential_hash`, compared with `crypto.timingSafeEqual`). No parallel
 * secret scheme is introduced; the gateway already holds this value
 * (site-gateway config `DEVICE_ID` / `DEVICE_CREDENTIAL`, used today by
 * HeartbeatWorker) and now sends it on every outbox delivery too.
 *
 * Why this guard exists at all: `/sync/events` applies REAL business effects
 * (creates orders, records cash payments) under a tenant that used to come
 * straight out of the unauthenticated request body / `x-tenant-id` header. Any
 * caller who knew or guessed a tenantId + locationId pair could write into another
 * business's books. The tenant now comes from the authenticated device row and
 * nothing else.
 *
 * Placement matters: SyncService deliberately applies an event's business effect
 * BEFORE its inbox dedup insert, so rejection has to happen up here in the guard
 * layer — by the time the service is reached, an unauthenticated event would
 * already have created an order.
 *
 * NO TRANSITIONAL / WARN-ONLY MODE — deliberate, see the decision record in
 * sync.controller.ts's doc comment.
 */
@Injectable()
export class SyncDeviceAuthGuard implements CanActivate {
  private readonly logger = new Logger(SyncDeviceAuthGuard.name);

  constructor(private readonly deviceService: DeviceService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const headers = request.headers ?? {};

    const deviceId = this.readHeader(headers[SYNC_DEVICE_ID_HEADER]);
    const credential = this.readHeader(headers[SYNC_DEVICE_CREDENTIAL_HEADER]);

    if (!deviceId || !credential) {
      // Fail closed: no credential means no tenant context, and there is no
      // "unauthenticated but still applied" path past this point.
      throw new UnauthorizedException('Missing device credential');
    }

    const device = await this.deviceService.findByIdForCredentialAuth(deviceId);

    // One uniform failure message for unknown / revoked / wrong-credential so the
    // endpoint is not a device-id enumeration oracle. The credential itself (and
    // its digest) is never logged, on success or failure.
    if (!device || device.status === 'revoked' || !device.credentialHash) {
      this.logger.warn(`Rejected /sync/events delivery for unknown or revoked device ${deviceId}`);
      throw new UnauthorizedException('Invalid device credential');
    }

    if (!timingSafeEqualHex(device.credentialHash, sha256Hex(credential))) {
      this.logger.warn(
        `Rejected /sync/events delivery with an invalid credential for device ${deviceId}`
      );
      throw new UnauthorizedException('Invalid device credential');
    }

    if (!device.tenantId) {
      throw new UnauthorizedException('Invalid device credential');
    }

    // Every /sync route is the Site Gateway's. A till or any other paired device on its own cloud
    // credential would otherwise choose the time of what it sends (occurredAt, a KDS bump), read
    // another till's bill, or take over a QR guest's bill. The credential is valid, the caller is
    // not the right kind of device: 403, not 401.
    if (device.deviceType !== 'site_gateway') {
      this.logger.warn(`Rejected /sync request from non-gateway device ${deviceId}`);
      throw new ForbiddenException('SYNC_DEVICE_GATEWAY_ONLY');
    }

    // A tenant claim that disagrees with the authenticated device is an attack
    // signal, not a routing hint — reject it loudly rather than silently
    // overriding it. (The body-level `dto.tenantId` equivalent of this check
    // lives in SyncService.ingestEvent, which owns effectiveTenantId.)
    const claimedTenantId = this.readHeader(headers['x-tenant-id']);
    if (claimedTenantId && claimedTenantId !== device.tenantId) {
      this.logger.warn(
        `Rejected /sync/events delivery from device ${deviceId}: x-tenant-id header claims a different tenant than the authenticated device`
      );
      throw new ForbiddenException('SYNC_EVENT_TENANT_MISMATCH');
    }

    // Downstream (controller -> SyncService) reads the tenant from here only.
    request.device = device;
    request.deviceId = device.id;
    request.tenantId = device.tenantId;
    request.locationId = device.locationId ?? undefined;

    return true;
  }

  private readHeader(value: unknown): string | undefined {
    const raw = Array.isArray(value) ? value[0] : value;
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
}
