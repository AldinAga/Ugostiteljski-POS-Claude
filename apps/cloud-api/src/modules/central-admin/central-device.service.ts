import { Inject, Injectable } from '@nestjs/common';
import * as schema from '../../database/schema';
import { count, desc, eq } from 'drizzle-orm';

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

    const [totalRow] = await this.db.select({ value: count() }).from(schema.devices).where(predicate);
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
    const [tenant] = await this.db.select().from(schema.tenants).where(eq(schema.tenants.id, device.tenantId)).limit(1);

    let locationName: string | null = null;
    if (device.locationId) {
      const [location] = await this.db.select().from(schema.locations).where(eq(schema.locations.id, device.locationId)).limit(1);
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
      // `devices.status` only distinguishes active/revoked — there is no heartbeat/
      // online-tracking mechanism (see `lastHeartbeatAt` below), so a live device
      // reads as UNKNOWN rather than a fabricated ONLINE/OFFLINE/DEGRADED guess.
      status: device.status === 'revoked' ? 'REVOKED' : 'UNKNOWN',
      appVersion: device.appVersion ?? null,
      protocolVersion: null, // no backing column
      entitlementRevision: null, // no per-device entitlement-ack tracking
      // `devices.last_seen_at` IS a real column, but it is only ever written once, at
      // pairing-code redemption (device.service.ts) — nothing updates it afterward
      // (no heartbeat/ping endpoint exists yet). Passed through as-is; treat it as
      // "last registered", not a live heartbeat.
      lastHeartbeatAt: device.lastSeenAt ?? null,
      connectedPos: null, // no backing column/tracking
      connectedKds: null, // no backing column/tracking
      createdAt: device.createdAt,
      revokedAt: device.revokedAt ?? null,
    };
  }
}
