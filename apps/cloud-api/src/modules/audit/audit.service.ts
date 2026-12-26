import { Injectable, Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { redactLogObject } from '../../common/logging/redaction';
import { eq, and, desc, gte, lte, sql, like } from 'drizzle-orm';

export interface AuditLogInput {
  tenantId?: string;
  actorType: 'user' | 'employee' | 'system' | 'device' | 'integration';
  actorId?: string;
  action: string;
  resourceType?: string;
  resourceId?: string;
  locationId?: string;
  correlationId?: string;
  requestId?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  ipAddress?: string;
  userAgent?: string;
}

export interface AuditLogFilter {
  limit?: number;
  offset?: number;
  fromDate?: Date;
  toDate?: Date;
  action?: string;
  actorId?: string;
  actorType?: string;
  resourceType?: string;
  resourceId?: string;
}

/**
 * Rows written before redaction existed still hold whatever a response carried (a gateway
 * assertion, a webhook secret, credential hashes), so every read scrubs before/after/metadata.
 */
export function redactAuditRow<T extends Record<string, any>>(row: T): T {
  return {
    ...row,
    before: redactLogObject(row.before ?? null),
    after: redactLogObject(row.after ?? null),
    metadata: redactLogObject(row.metadata ?? null),
  };
}

@Injectable()
export class AuditService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async log(entry: AuditLogInput): Promise<void> {
    try {
      await this.db.insert(schema.auditLogs).values({
        id: crypto.randomUUID(),
        tenantId: entry.tenantId ?? null,
        actorType: entry.actorType,
        actorId: entry.actorId ?? null,
        action: entry.action,
        resourceType: entry.resourceType ?? null,
        resourceId: entry.resourceId ?? null,
        locationId: entry.locationId ?? null,
        correlationId: entry.correlationId ?? null,
        requestId: entry.requestId ?? null,
        // Redacted on the way in and again on the way out: a response body stored here once
        // carried an assertion, a webhook secret and credential hashes (see redactAuditRow).
        before: redactLogObject(entry.before ?? null),
        after: redactLogObject(entry.after ?? null),
        metadata: redactLogObject(entry.metadata ?? null),
        ipAddress: entry.ipAddress ?? null,
        userAgent: entry.userAgent ?? null,
        createdAt: new Date(),
      });
    } catch (err) {
      // Never let audit failure break the request
      console.error('[AuditService] Failed to write audit log:', err);
    }
  }

  async findByTenant(tenantId: string, filter: AuditLogFilter = {}) {
    const conditions = [eq(schema.auditLogs.tenantId, tenantId)];

    if (filter.fromDate) {
      conditions.push(gte(schema.auditLogs.createdAt, filter.fromDate));
    }
    if (filter.toDate) {
      conditions.push(lte(schema.auditLogs.createdAt, filter.toDate));
    }
    if (filter.action) {
      conditions.push(like(schema.auditLogs.action, `%${filter.action}%`));
    }
    if (filter.actorId) {
      conditions.push(eq(schema.auditLogs.actorId, filter.actorId));
    }
    if (filter.actorType) {
      conditions.push(eq(schema.auditLogs.actorType, filter.actorType as any));
    }
    if (filter.resourceType) {
      conditions.push(eq(schema.auditLogs.resourceType, filter.resourceType));
    }
    if (filter.resourceId) {
      conditions.push(eq(schema.auditLogs.resourceId, filter.resourceId));
    }

    const limit = filter.limit ?? 100;
    const offset = filter.offset ?? 0;

    const [rows, total] = await Promise.all([
      this.db
        .select()
        .from(schema.auditLogs)
        .where(and(...conditions))
        .orderBy(desc(schema.auditLogs.createdAt))
        .limit(limit)
        .offset(offset),
      this.db
        .select({ count: sql<number>`count(*)` })
        .from(schema.auditLogs)
        .where(and(...conditions)),
    ]);

    return {
      data: rows.map(redactAuditRow),
      total: total[0]?.count ?? 0,
      limit,
      offset,
    };
  }

  /**
   * `tenantId` is REQUIRED, and it is the fix for a cross-tenant read.
   *
   * This method used to filter on the correlation id alone, and the route
   * behind it took no `@Req()`, so any authenticated caller could read any
   * tenant's audit rows — including their `before`/`after` payloads — given a
   * correlation id.
   *
   * A correlation id is not a secret and cannot be treated as one.
   * `AuditMiddleware` takes it from the client-supplied `x-correlation-id`
   * header (falling back to a random uuid when absent) and ECHOES IT BACK in
   * the response header. It is chosen by the caller and handed to the caller;
   * it identifies a trace, it does not authorize reading one.
   */
  async findByCorrelationId(correlationId: string, tenantId: string) {
    const rows = await this.db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.correlationId, correlationId),
          eq(schema.auditLogs.tenantId, tenantId)
        )
      )
      .orderBy(desc(schema.auditLogs.createdAt));
    return rows.map(redactAuditRow);
  }

  /**
   * `tenantId` is REQUIRED here too, though no route reaches this method today.
   * That is the reason rather than an objection: an unscoped read helper is a
   * pre-built surface for whoever wires it up next, and an actor id is not
   * tenant-unique in any way the query can rely on.
   */
  async findByActor(actorType: string, actorId: string, tenantId: string, limit = 100) {
    const rows = await this.db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.actorType, actorType as any),
          eq(schema.auditLogs.actorId, actorId),
          eq(schema.auditLogs.tenantId, tenantId)
        )
      )
      .orderBy(desc(schema.auditLogs.createdAt))
      .limit(limit);
    return rows.map(redactAuditRow);
  }

  async exportRange(tenantId: string, fromDate: Date, toDate: Date) {
    const rows = await this.db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.tenantId, tenantId),
          gte(schema.auditLogs.createdAt, fromDate),
          lte(schema.auditLogs.createdAt, toDate)
        )
      )
      .orderBy(desc(schema.auditLogs.createdAt));
    return rows.map(redactAuditRow);
  }
}
