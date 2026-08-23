import { Inject, Injectable } from '@nestjs/common';
import * as schema from '../../database/schema';
import { count, desc, eq } from 'drizzle-orm';

const PAYLOAD_STATUS_TO_FRONTEND: Record<string, string> = {
  active: 'ACTIVE',
  suspended: 'SUSPENDED',
  expired: 'EXPIRED',
};

export interface EntitlementListParams {
  page?: number;
  pageSize?: number;
}

/**
 * Handles `/central/entitlements` — a fleet-wide, cross-tenant paginated list of
 * `entitlement_snapshots` rows (joined to `tenants` for a display name), each mapped
 * to `EntitlementRevisionSummary`. Reuses the SAME `entitlement_snapshots` table
 * EntitlementService already writes to (via CentralSubscriptionService's
 * issueSnapshotFor) — this is a read-only cross-tenant projection over it, not a new
 * write path.
 */
@Injectable()
export class CentralEntitlementService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  async list(params: EntitlementListParams = {}) {
    const page = Math.max(params.page ?? 1, 1);
    const pageSize = Math.min(Math.max(params.pageSize ?? 50, 1), 200);
    const offset = (page - 1) * pageSize;

    const rows = await this.db
      .select()
      .from(schema.entitlementSnapshots)
      .orderBy(desc(schema.entitlementSnapshots.issuedAt))
      .limit(pageSize)
      .offset(offset);

    const [totalRow] = await this.db.select({ value: count() }).from(schema.entitlementSnapshots);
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

  private async toView(snapshot: any) {
    const [tenant] = await this.db
      .select()
      .from(schema.tenants)
      .where(eq(schema.tenants.id, snapshot.tenantId))
      .limit(1);
    const payload = snapshot.payload ?? {};
    const moduleEntitlements = Array.isArray(payload.module_entitlements)
      ? payload.module_entitlements
      : [];

    return {
      id: snapshot.id,
      tenantId: snapshot.tenantId,
      tenantName: tenant?.name,
      revision: payload.revision ?? 0,
      status: PAYLOAD_STATUS_TO_FRONTEND[payload.status] ?? 'EXPIRED',
      validFrom: payload.valid_from ?? snapshot.issuedAt,
      validUntil: payload.valid_until ?? snapshot.expiresAt,
      issuedAt: snapshot.issuedAt,
      keyId: snapshot.issuerKeyId,
      moduleCount: moduleEntitlements.filter((m: any) => m.entitled).length,
      // No ack-tracking mechanism exists (no device-side ack/nack table for entitlement
      // delivery) — PENDING is the most honest "unknown" default in this enum, never
      // fabricated as ACKED/STALE/FAILED. See report.
      ackStatus: 'PENDING' as const,
    };
  }
}
