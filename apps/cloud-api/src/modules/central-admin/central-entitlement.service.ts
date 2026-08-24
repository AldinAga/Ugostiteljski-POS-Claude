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
 * `entitlement_snapshots` rows, each mapped to `EntitlementRevisionSummary`. Reuses
 * the SAME `entitlement_snapshots` table EntitlementService already writes to (via
 * CentralSubscriptionService's issueSnapshotFor) — this is a read-only cross-tenant
 * projection over it, not a new write path.
 *
 * The tenant display name comes from a real LEFT JOIN in the page query. It used to
 * be a per-row `SELECT * FROM tenants WHERE id = ?` inside `toView`, which at the
 * DTO's max `pageSize` of 200 meant 200 extra single-row queries per request; the
 * list is now two statements total (the page and its COUNT) no matter how many rows
 * come back.
 */
@Injectable()
export class CentralEntitlementService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  async list(params: EntitlementListParams = {}) {
    const page = Math.max(params.page ?? 1, 1);
    const pageSize = Math.min(Math.max(params.pageSize ?? 50, 1), 200);
    const offset = (page - 1) * pageSize;

    const rows = await this.db
      .select({
        snapshot: schema.entitlementSnapshots,
        tenantName: schema.tenants.name,
      })
      .from(schema.entitlementSnapshots)
      .leftJoin(schema.tenants, eq(schema.tenants.id, schema.entitlementSnapshots.tenantId))
      .orderBy(desc(schema.entitlementSnapshots.issuedAt))
      .limit(pageSize)
      .offset(offset);

    const [totalRow] = await this.db.select({ value: count() }).from(schema.entitlementSnapshots);
    const total = Number(totalRow?.value ?? 0);

    const data = rows.map((row: any) => this.toView(row.snapshot, row.tenantName ?? undefined));

    return {
      data,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  private toView(snapshot: any, tenantName: string | undefined) {
    const payload = snapshot.payload ?? {};
    const moduleEntitlements = Array.isArray(payload.module_entitlements)
      ? payload.module_entitlements
      : [];

    return {
      id: snapshot.id,
      tenantId: snapshot.tenantId,
      tenantName,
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
