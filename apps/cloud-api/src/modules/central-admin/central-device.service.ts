import { Inject, Injectable } from '@nestjs/common';
import * as schema from '../../database/schema';
import { count, desc, eq } from 'drizzle-orm';

/**
 * How stale `devices.last_seen_at` may be before a device is considered OFFLINE rather
 * than ONLINE. `POST /devices/:id/heartbeat` (device.controller.ts) is the mechanism that
 * now refreshes `last_seen_at`; the Site Gateway's heartbeat worker sends one roughly
 * every 45s (see apps/site-gateway HEARTBEAT_INTERVAL_MS default). This window is set to
 * several multiples of that so a couple of missed/delayed beats (a slow network blip)
 * don't flip a healthy device to OFFLINE, while a genuine outage is still caught within
 * a few minutes. Arbitrary, documented — no product-defined SLA exists yet.
 */
export const DEVICE_ONLINE_THRESHOLD_MS = 3 * 60 * 1000; // 3 minutes

/** `devices.device_type` (DB enum) -> frontend `DeviceType`. */
const DB_DEVICE_TYPE_TO_FRONTEND: Record<string, string> = {
  pos: 'POS',
  kds: 'KDS',
  site_gateway: 'GATEWAY',
  owner_mobile: 'OWNER_MOBILE',
  // `backoffice_terminal` / `print_agent` have no dedicated frontend DeviceType value.
  backoffice_terminal: 'OTHER',
  print_agent: 'OTHER',
};

export interface DeviceListParams {
  tenantId?: string;
  page?: number;
  pageSize?: number;
}

/**
 * Handles `/central/devices?tenantId=`. The EXISTING `DeviceService`
 * (apps/cloud-api/src/modules/devices/device.service.ts) is tenant-scoped by design —
 * `findByTenant` requires a `tenantId` and its controller pulls that from
 * `request.tenantId` set by the tenant-JWT guard chain. Central-admin has no single
 * tenant context (this endpoint spans ALL tenants, optionally filtered), so calling
 * that service isn't a fit; this is a new, analogous read-only query over the SAME
 * `devices` table (no new schema, no duplicated write/pairing logic — those stay in
 * `DeviceService`), joined to `tenants`/`locations` for display names.
 */
@Injectable()
export class CentralDeviceService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  async list(params: DeviceListParams) {
    const page = Math.max(params.page ?? 1, 1);
    const pageSize = Math.min(Math.max(params.pageSize ?? 50, 1), 200);
    const offset = (page - 1) * pageSize;

    const predicate = params.tenantId ? eq(schema.devices.tenantId, params.tenantId) : undefined;

    const rows = await this.db
      .select()
      .from(schema.devices)
      .where(predicate)
      .orderBy(desc(schema.devices.createdAt))
      .limit(pageSize)
      .offset(offset);

    const [totalRow] = await this.db
      .select({ value: count() })
      .from(schema.devices)
      .where(predicate);
    const total = Number(totalRow?.value ?? 0);

    const data = await Promise.all(rows.map((row: any) => this.toView(row)));

    return {
      data,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  private async toView(device: any) {
    const [tenant] = await this.db
      .select()
      .from(schema.tenants)
      .where(eq(schema.tenants.id, device.tenantId))
      .limit(1);

    let locationName: string | null = null;
    if (device.locationId) {
      const [location] = await this.db
        .select()
        .from(schema.locations)
        .where(eq(schema.locations.id, device.locationId))
        .limit(1);
      locationName = location?.name ?? null;
    }

    return {
      id: device.id,
      tenantId: device.tenantId,
      tenantName: tenant?.name,
      locationId: device.locationId,
      locationName,
      type: DB_DEVICE_TYPE_TO_FRONTEND[device.deviceType] ?? 'OTHER',
      displayName: device.name,
      // `devices.status` distinguishes active/revoked; for active devices, ONLINE/OFFLINE
      // is now derived from `last_seen_at` freshness — `POST /devices/:id/heartbeat`
      // (device.service.ts) refreshes it periodically (Site Gateway's heartbeat worker),
      // so a stale-or-never-seen timestamp genuinely means the device hasn't reported in.
      status: device.status === 'revoked' ? 'REVOKED' : this.deriveOnlineStatus(device.lastSeenAt),
      appVersion: device.appVersion ?? null,
      protocolVersion: null, // no backing column
      entitlementRevision: null, // no per-device entitlement-ack tracking
      // `devices.last_seen_at` is refreshed on every accepted heartbeat (see
      // DeviceService.heartbeat), in addition to being set once at pairing-code
      // redemption — this is now a live "last seen" timestamp, not just "last registered".
      lastHeartbeatAt: device.lastSeenAt ?? null,
      connectedPos: null, // no backing column/tracking
      connectedKds: null, // no backing column/tracking
      createdAt: device.createdAt,
      revokedAt: device.revokedAt ?? null,
    };
  }

  /** ONLINE if seen within DEVICE_ONLINE_THRESHOLD_MS, OFFLINE if stale or never seen. */
  private deriveOnlineStatus(lastSeenAt: Date | string | null | undefined): 'ONLINE' | 'OFFLINE' {
    if (!lastSeenAt) return 'OFFLINE';
    const seenAt =
      lastSeenAt instanceof Date ? lastSeenAt.getTime() : new Date(lastSeenAt).getTime();
    if (Number.isNaN(seenAt)) return 'OFFLINE';
    return Date.now() - seenAt <= DEVICE_ONLINE_THRESHOLD_MS ? 'ONLINE' : 'OFFLINE';
  }
}
