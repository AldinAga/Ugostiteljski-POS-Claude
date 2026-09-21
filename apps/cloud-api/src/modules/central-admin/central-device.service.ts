import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import * as schema from '../../database/schema';
import { and, count, desc, eq, ilike, inArray, or } from 'drizzle-orm';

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

/**
 * Frontend `DeviceType` -> the `devices.device_type` DB enum values it covers.
 * The inverse of DB_DEVICE_TYPE_TO_FRONTEND, and one-to-many because OTHER is the
 * bucket for the two DB types with no dedicated frontend value.
 */
/** DB-side enum values, so `inArray` type-checks against the `device_type` column. */
type DbDeviceType = (typeof schema.devices.deviceType)['_']['data'];

const FRONTEND_DEVICE_TYPE_TO_DB: Record<string, DbDeviceType[]> = {
  POS: ['pos'],
  KDS: ['kds'],
  GATEWAY: ['site_gateway'],
  OWNER_MOBILE: ['owner_mobile'],
  OTHER: ['backoffice_terminal', 'print_agent'],
};

export interface DeviceListParams {
  /**
   * FILTER, not authorization — and this comment is the fix.
   *
   * The audit that swept every optional `tenantId` in this codebase had to stop
   * at each one and work out which it was, because the two are indistinguishable
   * by shape. Three endpoints had already shipped with no tenant scoping at all
   * because a parameter that looked like this one was in fact the missing kind.
   *
   * This route serves the `central_admin_users` principal behind
   * `CentralAuthGuard`, which verifies a JWT signed with a SEPARATE secret
   * (`CENTRAL_JWT_SECRET`) and requires `scope === 'central_admin'`. A tenant
   * employee's token fails signature verification there; `request.tenantId` is
   * never set on these routes. Absent means ALL TENANTS, by design.
   *
   * So this one stays optional. Do not "fix" it to required.
   */
  tenantId?: string;
  /** Free-text search over device name / tenant name / location name. */
  q?: string;
  /** Frontend `DeviceType` (see FRONTEND_DEVICE_TYPE_TO_DB). */
  type?: string;
  page?: number;
  pageSize?: number;
}

/**
 * Handles `/central/devices?tenantId=&q=&type=`. The EXISTING `DeviceService`
 * (apps/cloud-api/src/modules/devices/device.service.ts) is tenant-scoped by design —
 * `findByTenant` requires a `tenantId` and its controller pulls that from
 * `request.tenantId` set by the tenant-JWT guard chain. Central-admin has no single
 * tenant context (this endpoint spans ALL tenants, optionally filtered), so calling
 * that service isn't a fit; this is a new, analogous read-only query over the SAME
 * `devices` table (no new schema, no duplicated write/pairing logic — those stay in
 * `DeviceService`).
 *
 * `tenants`/`locations` display names come from real LEFT JOINs in the page query
 * itself (two statements per request — the page and its COUNT — regardless of how
 * many rows come back), which is also what makes `q` able to match on a tenant or
 * location name: the filter runs in the database over the WHOLE table, so a match
 * on page 4 is found from page 1 and `total`/`totalPages` describe the filtered set.
 */
@Injectable()
export class CentralDeviceService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  async list(params: DeviceListParams) {
    const page = Math.max(params.page ?? 1, 1);
    const pageSize = Math.min(Math.max(params.pageSize ?? 50, 1), 200);
    const offset = (page - 1) * pageSize;

    const predicate = this.buildPredicate(params);

    const rows = await this.db
      .select({
        device: schema.devices,
        tenantName: schema.tenants.name,
        locationName: schema.locations.name,
      })
      .from(schema.devices)
      .leftJoin(schema.tenants, eq(schema.tenants.id, schema.devices.tenantId))
      .leftJoin(schema.locations, eq(schema.locations.id, schema.devices.locationId))
      .where(predicate)
      .orderBy(desc(schema.devices.createdAt))
      .limit(pageSize)
      .offset(offset);

    // The COUNT carries the same joins + predicate as the page query, so `total`
    // always describes exactly the set the table is paging through.
    const [totalRow] = await this.db
      .select({ value: count() })
      .from(schema.devices)
      .leftJoin(schema.tenants, eq(schema.tenants.id, schema.devices.tenantId))
      .leftJoin(schema.locations, eq(schema.locations.id, schema.devices.locationId))
      .where(predicate);
    const total = Number(totalRow?.value ?? 0);

    const data = rows.map((row: any) =>
      this.toView(row.device, row.tenantName ?? undefined, row.locationName ?? null)
    );

    return {
      data,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  private buildPredicate(params: DeviceListParams) {
    const filters: any[] = [];
    if (params.tenantId) filters.push(eq(schema.devices.tenantId, params.tenantId));

    if (params.type) {
      // An unrecognized type would otherwise silently degrade to "no filter" and show
      // everything; `[]` in an IN list matches nothing, which is the honest answer.
      const dbTypes = FRONTEND_DEVICE_TYPE_TO_DB[params.type] ?? [];
      filters.push(inArray(schema.devices.deviceType, dbTypes));
    }

    if (params.q) {
      const term = `%${params.q}%`;
      filters.push(
        or(
          ilike(schema.devices.name, term),
          ilike(schema.tenants.name, term),
          ilike(schema.locations.name, term)
        )
      );
    }

    if (filters.length === 0) return undefined;
    return filters.length === 1 ? filters[0] : and(...filters);
  }

  private toView(device: any, tenantName: string | undefined, locationName: string | null) {
    return {
      id: device.id,
      tenantId: device.tenantId,
      tenantName,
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
      // ADR-0021 — surfaced on the list row so central-admin-web can offer the
      // channel dropdown inline without an extra per-row GET.
      updateChannel: device.updateChannel,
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

  /**
   * `GET /central/devices/:id/update-channel` (ADR-0021). `latestVersionForChannel`
   * reads `device_update_channel_versions`, a stand-in reference table until a real
   * release-manifest feed exists (ADR-0021's Migration/Reversal notes) — this method
   * is the one place that stand-in should be swapped out later, callers never see
   * the difference. Scoped by device id ONLY, not tenant, matching this whole
   * controller's central-admin cross-tenant authority (see DeviceListParams's doc
   * comment above on why tenantId is a filter here, not an authorization boundary).
   */
  async getUpdateChannel(deviceId: string) {
    const [device] = await this.db
      .select({
        id: schema.devices.id,
        updateChannel: schema.devices.updateChannel,
      })
      .from(schema.devices)
      .where(eq(schema.devices.id, deviceId))
      .limit(1);
    if (!device) throw new NotFoundException('Device not found');

    const [versionRow] = await this.db
      .select({ latestVersion: schema.deviceUpdateChannelVersions.latestVersion })
      .from(schema.deviceUpdateChannelVersions)
      .where(eq(schema.deviceUpdateChannelVersions.channel, device.updateChannel))
      .limit(1);

    return {
      channel: device.updateChannel,
      latestVersionForChannel: versionRow?.latestVersion ?? null,
    };
  }

  /** `PATCH /central/devices/:id/channel` — central-admin moves a device between rollout cohorts. */
  async setUpdateChannel(deviceId: string, channel: 'internal' | 'pilot' | 'stable') {
    const [device] = await this.db
      .update(schema.devices)
      .set({ updateChannel: channel, updatedAt: new Date() })
      .where(eq(schema.devices.id, deviceId))
      .returning();
    if (!device) throw new NotFoundException('Device not found');
    return { id: device.id, channel: device.updateChannel };
  }
}
