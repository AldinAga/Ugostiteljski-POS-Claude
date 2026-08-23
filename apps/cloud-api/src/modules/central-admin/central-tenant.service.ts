import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import * as schema from '../../database/schema';
import { and, count, desc, eq, ilike, or } from 'drizzle-orm';
import {
  TECHNICAL_TO_DB_TENANT_STATUS,
  dbSubscriptionStatusToFrontend,
  dbTenantStatusToTechnical,
} from './central-admin.mappers';

export interface TenantListParams {
  page?: number;
  pageSize?: number;
  q?: string;
}

/**
 * Handles `/central/tenants`. Reuses the existing `tenants`/`legal_entities`/`locations`/
 * `devices`/`subscriptions`/`plans` tables — no new schema. Several fields on the
 * frontend's `Tenant` type have no backing column at all; those are filled with
 * documented defaults (see class-level fields below and the task report), never
 * fabricated business data.
 */
@Injectable()
export class CentralTenantService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  async list(params: TenantListParams) {
    const page = Math.max(params.page ?? 1, 1);
    const pageSize = Math.min(Math.max(params.pageSize ?? 50, 1), 200);
    const offset = (page - 1) * pageSize;

    const predicate = params.q
      ? or(ilike(schema.tenants.name, `%${params.q}%`), ilike(schema.tenants.slug, `%${params.q}%`))
      : undefined;

    const rows = await this.db
      .select()
      .from(schema.tenants)
      .where(predicate)
      .orderBy(desc(schema.tenants.createdAt))
      .limit(pageSize)
      .offset(offset);

    const [totalRow] = await this.db
      .select({ value: count() })
      .from(schema.tenants)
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

  async getById(id: string) {
    const tenant = await this.findTenantOrThrow(id);
    return this.toView(tenant);
  }

  /**
   * Applies `PATCH /tenants/:id/status`. `technicalStatus` maps directly onto
   * `tenants.status` (see central-admin.mappers.ts). `subscriptionStatus` has no
   * column of its own — it's derived from the tenant's current subscription — so
   * changing it means changing that subscription's status instead; the caller
   * (CentralSubscriptionService, via the controller) is responsible for that half
   * and for re-issuing an entitlement snapshot afterwards.
   */
  async updateTechnicalStatus(id: string, technicalStatus: string) {
    await this.findTenantOrThrow(id);
    const dbStatus = TECHNICAL_TO_DB_TENANT_STATUS[technicalStatus];
    if (!dbStatus) {
      throw new BadRequestException(`Unknown technicalStatus: ${technicalStatus}`);
    }
    await this.db
      .update(schema.tenants)
      .set({ status: dbStatus, updatedAt: new Date() })
      .where(eq(schema.tenants.id, id));
  }

  private async findTenantOrThrow(id: string) {
    const [tenant] = await this.db
      .select()
      .from(schema.tenants)
      .where(eq(schema.tenants.id, id))
      .limit(1);
    if (!tenant) {
      throw new NotFoundException(`Tenant ${id} not found`);
    }
    return tenant;
  }

  private async toView(tenant: any) {
    const [legalEntity] = await this.db
      .select()
      .from(schema.legalEntities)
      .where(
        and(eq(schema.legalEntities.tenantId, tenant.id), eq(schema.legalEntities.isDefault, true))
      )
      .limit(1);

    const [subscription] = await this.db
      .select()
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.tenantId, tenant.id))
      .orderBy(desc(schema.subscriptions.createdAt))
      .limit(1);

    let plan: any = null;
    if (subscription?.planId) {
      const planRows = await this.db
        .select()
        .from(schema.plans)
        .where(eq(schema.plans.id, subscription.planId))
        .limit(1);
      plan = planRows[0] ?? null;
    }

    const [locationCountRow] = await this.db
      .select({ value: count() })
      .from(schema.locations)
      .where(eq(schema.locations.tenantId, tenant.id));
    const [deviceCountRow] = await this.db
      .select({ value: count() })
      .from(schema.devices)
      .where(eq(schema.devices.tenantId, tenant.id));

    return {
      id: tenant.id,
      displayName: tenant.name,
      // legal_entities has no guaranteed default row; fall back to the tenant's own name.
      legalName: legalEntity?.name ?? tenant.name,
      slug: tenant.slug,
      taxIdentifier: legalEntity?.taxId ?? null,
      registrationNumber: legalEntity?.registrationNumber ?? null,
      // No dedicated billing-email column anywhere; the legal entity's contact email
      // is the closest real data and is reused for both fields below.
      billingEmail: legalEntity?.contactEmail ?? null,
      primaryContactName: null, // no backing column
      primaryContactEmail: legalEntity?.contactEmail ?? null,
      primaryContactPhone: legalEntity?.contactPhone ?? null,
      subscriptionStatus: dbSubscriptionStatusToFrontend(subscription?.status),
      technicalStatus: dbTenantStatusToTechnical(tenant.status),
      // `tenants`/`locations` have no tenant-level default timezone/currency column;
      // `locations.timezone`/`locations.currency` default to these same values, so they
      // are reused here as the platform-wide default rather than invented values.
      defaultTimezone: 'Europe/Belgrade',
      defaultCurrency: 'RSD',
      planId: subscription?.planId ?? null,
      planName: plan?.name ?? null,
      locationCount: Number(locationCountRow?.value ?? 0),
      deviceCount: Number(deviceCountRow?.value ?? 0),
      validUntil: subscription?.currentPeriodEnd ?? null,
      createdAt: tenant.createdAt,
      updatedAt: tenant.updatedAt,
      activatedAt: null, // no backing column
      suspendedAt: null, // no backing column
      cancelledAt: null, // no backing column
      version: 1, // no optimistic-concurrency column on `tenants`
    };
  }
}
