import { Inject, Injectable } from '@nestjs/common';
import * as schema from '../../database/schema';
import { and, count, desc, eq, or, sql } from 'drizzle-orm';

export interface AuditListParams {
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
  /** Free-text search over action / actor id / tenant name / resource type. */
  q?: string;
  page?: number;
  pageSize?: number;
}

/** `audit_logs.actor_type` (DB enum) -> the frontend `AuditEvent.actorType` union. */
const DB_ACTOR_TYPE_TO_FRONTEND: Record<string, string> = {
  user: 'USER',
  employee: 'EMPLOYEE',
  system: 'SYSTEM',
  device: 'DEVICE',
  integration: 'INTEGRATION',
};

/**
 * Handles `/central/audit?tenantId=&q=`.
 *
 * The audit trail is REAL: `audit_logs` (schema/index.ts) is written by AuditService /
 * AuditInterceptor across the app. The existing `AuditService.findByTenant`
 * (apps/cloud-api/src/modules/audit/audit.service.ts) always requires a `tenantId` and
 * its controller takes that from the tenant guard chain, so it cannot serve a
 * cross-tenant operator feed; this is a new read-only query over the SAME table,
 * following CentralDeviceService's shape. Nothing writes audit rows here — that stays
 * in AuditService, which remains the only writer.
 *
 * Two statements per request (page + COUNT) regardless of `pageSize`; the tenant
 * display name is a LEFT JOIN in the page query, not a lookup per row.
 */
@Injectable()
export class CentralAuditService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  async list(params: AuditListParams) {
    const page = Math.max(params.page ?? 1, 1);
    const pageSize = Math.min(Math.max(params.pageSize ?? 50, 1), 200);
    const offset = (page - 1) * pageSize;

    const predicate = this.buildPredicate(params);

    const rows = await this.db
      .select({
        entry: schema.auditLogs,
        tenantName: schema.tenants.name,
      })
      .from(schema.auditLogs)
      .leftJoin(schema.tenants, eq(schema.tenants.id, schema.auditLogs.tenantId))
      .where(predicate)
      .orderBy(desc(schema.auditLogs.createdAt))
      .limit(pageSize)
      .offset(offset);

    const [totalRow] = await this.db
      .select({ value: count() })
      .from(schema.auditLogs)
      .leftJoin(schema.tenants, eq(schema.tenants.id, schema.auditLogs.tenantId))
      .where(predicate);
    const total = Number(totalRow?.value ?? 0);

    const data = rows.map((row: any) => this.toView(row.entry, row.tenantName ?? null));

    return {
      data,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  private buildPredicate(params: AuditListParams) {
    const filters: any[] = [];
    if (params.tenantId) filters.push(eq(schema.auditLogs.tenantId, params.tenantId));

    if (params.q) {
      const term = `%${params.q}%`;
      filters.push(
        or(
          sql`${schema.auditLogs.action} ILIKE ${term}`,
          sql`${schema.auditLogs.actorId} ILIKE ${term}`,
          sql`${schema.auditLogs.resourceType} ILIKE ${term}`,
          sql`${schema.tenants.name} ILIKE ${term}`
        )
      );
    }

    if (filters.length === 0) return undefined;
    return filters.length === 1 ? filters[0] : and(...filters);
  }

  private toView(entry: any, tenantName: string | null) {
    const metadata = (entry.metadata ?? {}) as Record<string, unknown>;
    const reason = typeof metadata.reason === 'string' ? metadata.reason : null;

    return {
      id: entry.id,
      actorId: entry.actorId ?? null,
      actorType: DB_ACTOR_TYPE_TO_FRONTEND[entry.actorType] ?? 'SYSTEM',
      // `audit_logs.actor_id` is a plain varchar with NO foreign key (an actor may be a
      // central admin, a tenant employee, a device or a worker — different tables, and
      // the row must survive the actor being deleted). There is therefore nothing to
      // join a display name from, and one is never invented: the UI falls back to the id.
      actorName: null,
      tenantId: entry.tenantId ?? null,
      tenantName,
      locationId: entry.locationId ?? null,
      action: entry.action,
      entityType: entry.resourceType ?? null,
      entityId: entry.resourceId ?? null,
      // Only surfaced when a writer actually recorded one in `metadata.reason`.
      reason,
      ip: entry.ipAddress ?? null,
      createdAt: entry.createdAt,
    };
  }
}
