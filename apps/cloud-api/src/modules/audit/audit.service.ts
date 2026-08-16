import { Injectable, Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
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
        before: entry.before ?? null,
        after: entry.after ?? null,
        metadata: entry.metadata ?? null,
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
      data: rows,
      total: total[0]?.count ?? 0,
      limit,
      offset,
    };
  }

  async findByCorrelationId(correlationId: string) {
    return this.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.correlationId, correlationId))
      .orderBy(desc(schema.auditLogs.createdAt));
  }

  async findByActor(actorType: string, actorId: string, limit = 100) {
    return this.db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.actorType, actorType as any),
          eq(schema.auditLogs.actorId, actorId)
        )
      )
      .orderBy(desc(schema.auditLogs.createdAt))
      .limit(limit);
  }

  async exportRange(tenantId: string, fromDate: Date, toDate: Date) {
    return this.db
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
  }
}