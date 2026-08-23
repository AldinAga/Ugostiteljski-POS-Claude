import { Inject, Injectable } from '@nestjs/common';
import * as schema from '../../database/schema';
import { and, count, eq, gte, lte } from 'drizzle-orm';
import { DEVICE_ONLINE_THRESHOLD_MS } from './central-device.service';

/** How far ahead a subscription's `currentPeriodEnd` must fall to count as "expiring soon". Documented, arbitrary window — no product-defined SLA exists yet. */
const EXPIRING_SOON_WINDOW_DAYS = 7;

/**
 * Handles `/central/health/summary`. Every field is computed from real rows where a
 * real signal exists (tenant/subscription/location/device counts); fields with no
 * backing data model are `0` with an inline comment, never fabricated. See the task
 * report for the full real-vs-placeholder breakdown.
 */
@Injectable()
export class CentralHealthService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  async getSummary() {
    const [
      activeTenantsRow,
      trialSubsRow,
      expiringSubsRow,
      expiredSubsRow,
      suspendedSubsRow,
      activeLocationsRow,
      posDevicesRow,
      kdsDevicesRow,
      activeGatewaysRow,
      onlineGatewaysRow,
    ] = await Promise.all([
      this.db
        .select({ value: count() })
        .from(schema.tenants)
        .where(eq(schema.tenants.status, 'active')),
      this.db
        .select({ value: count() })
        .from(schema.subscriptions)
        .where(eq(schema.subscriptions.status, 'trialing')),
      this.db
        .select({ value: count() })
        .from(schema.subscriptions)
        .where(
          and(
            gte(schema.subscriptions.currentPeriodEnd, new Date()),
            lte(
              schema.subscriptions.currentPeriodEnd,
              new Date(Date.now() + EXPIRING_SOON_WINDOW_DAYS * 24 * 60 * 60 * 1000)
            )
          )
        ),
      // The DB `subscription_status` enum has no distinct "expired" value (see
      // central-admin.mappers.ts) — expiry is modelled as `canceled`, the same DB
      // value the frontend's CANCELLED status also maps from. This count is therefore
      // "canceled" in the DB sense, an honest but imperfect proxy for "expired".
      this.db
        .select({ value: count() })
        .from(schema.subscriptions)
        .where(eq(schema.subscriptions.status, 'canceled')),
      this.db
        .select({ value: count() })
        .from(schema.subscriptions)
        .where(eq(schema.subscriptions.status, 'suspended')),
      this.db
        .select({ value: count() })
        .from(schema.locations)
        .where(eq(schema.locations.isActive, true)),
      this.db
        .select({ value: count() })
        .from(schema.devices)
        .where(eq(schema.devices.deviceType, 'pos')),
      this.db
        .select({ value: count() })
        .from(schema.devices)
        .where(eq(schema.devices.deviceType, 'kds')),
      // Total active (non-revoked) gateways — online/offline is a split of this count,
      // derived below from a fresh-heartbeat sub-count rather than a separate query,
      // so the two numbers are always internally consistent.
      this.db
        .select({ value: count() })
        .from(schema.devices)
        .where(
          and(eq(schema.devices.deviceType, 'site_gateway'), eq(schema.devices.status, 'active'))
        ),
      // `devices.last_seen_at` is now refreshed by `POST /devices/:id/heartbeat`
      // (DeviceService.heartbeat) in addition to pairing-code redemption, so a device
      // seen within DEVICE_ONLINE_THRESHOLD_MS is a real "online" signal.
      this.db
        .select({ value: count() })
        .from(schema.devices)
        .where(
          and(
            eq(schema.devices.deviceType, 'site_gateway'),
            eq(schema.devices.status, 'active'),
            gte(schema.devices.lastSeenAt, new Date(Date.now() - DEVICE_ONLINE_THRESHOLD_MS))
          )
        ),
    ]);

    const activeGateways = this.toNumber(activeGatewaysRow);
    const onlineGateways = this.toNumber(onlineGatewaysRow);

    return {
      activeTenants: this.toNumber(activeTenantsRow),
      trialTenants: this.toNumber(trialSubsRow),
      subscriptionsExpiring: this.toNumber(expiringSubsRow),
      expired: this.toNumber(expiredSubsRow),
      suspended: this.toNumber(suspendedSubsRow),
      activeLocations: this.toNumber(activeLocationsRow),
      onlineGateways,
      offlineGateways: Math.max(0, activeGateways - onlineGateways),
      posDevices: this.toNumber(posDevicesRow),
      kdsDevices: this.toNumber(kdsDevicesRow),
      // No ack/nack tracking table exists for entitlement snapshot delivery to
      // devices/gateways.
      entitlementSyncFailures: 0,
      // No fleet-warning/alerting system exists yet.
      criticalFleetWarnings: 0,
    };
  }

  private toNumber(rows: Array<{ value: unknown }>): number {
    return Number(rows?.[0]?.value ?? 0);
  }
}
