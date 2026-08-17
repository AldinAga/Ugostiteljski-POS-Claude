import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import * as schema from '../../database/schema';
import { asc, eq } from 'drizzle-orm';
import { ALL_MODULES } from '@pos/module-registry';

export interface CentralPlanInput {
  code: string;
  name: string;
  priceMonthlyCents: number;
  features?: string[];
  isActive?: boolean;
}

export interface CentralPlanUpdateInput {
  code?: string;
  name?: string;
  priceMonthlyCents?: number;
  features?: string[];
  isActive?: boolean;
}

/**
 * Handles `/central/plans` CRUD over the existing `plans` table. `features` is
 * validated against `@pos/module-registry`'s `ALL_MODULES` catalog — any key not in
 * the real module registry is rejected, so a plan can never reference a module that
 * doesn't exist.
 */
@Injectable()
export class CentralPlanService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  async list() {
    const rows = await this.db.select().from(schema.plans).orderBy(asc(schema.plans.priceMonthlyCents));
    return rows.map((row: any) => this.toView(row));
  }

  async getById(id: string) {
    const plan = await this.findOrThrow(id);
    return this.toView(plan);
  }

  async create(data: CentralPlanInput) {
    const features = this.validateFeatures(data.features);
    const [plan] = await this.db
      .insert(schema.plans)
      .values({
        id: crypto.randomUUID(),
        code: data.code,
        name: data.name,
        priceMonthlyCents: data.priceMonthlyCents,
        features,
        isActive: data.isActive ?? true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return this.toView(plan);
  }

  async update(id: string, data: CentralPlanUpdateInput) {
    await this.findOrThrow(id);

    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (data.code !== undefined) patch.code = data.code;
    if (data.name !== undefined) patch.name = data.name;
    if (data.priceMonthlyCents !== undefined) patch.priceMonthlyCents = data.priceMonthlyCents;
    if (data.isActive !== undefined) patch.isActive = data.isActive;
    if (data.features !== undefined) patch.features = this.validateFeatures(data.features);

    const [plan] = await this.db.update(schema.plans).set(patch).where(eq(schema.plans.id, id)).returning();
    return this.toView(plan);
  }

  async delete(id: string): Promise<void> {
    await this.findOrThrow(id);
    await this.db.delete(schema.plans).where(eq(schema.plans.id, id));
  }

  /** Returns the raw DB row (features normalized to an array), for callers that need real feature keys — e.g. entitlement issuance. */
  async findRawById(id: string) {
    const plan = await this.findOrThrow(id);
    return { ...plan, features: this.normalizeFeatures(plan.features) };
  }

  private validateFeatures(features: string[] | undefined): string[] {
    const normalized = features ?? [];
    const unknown = normalized.filter((key) => !(key in ALL_MODULES));
    if (unknown.length > 0) {
      throw new BadRequestException(`Unknown module key(s) in features: ${unknown.join(', ')}`);
    }
    return normalized;
  }

  private normalizeFeatures(features: unknown): string[] {
    if (Array.isArray(features)) return features as string[];
    // Legacy/default rows store `features` as `{}` (the old PlanService default) rather
    // than an array; treat anything non-array as "no modules entitled".
    return [];
  }

  private async findOrThrow(id: string) {
    const [plan] = await this.db.select().from(schema.plans).where(eq(schema.plans.id, id)).limit(1);
    if (!plan) {
      throw new NotFoundException(`Plan ${id} not found`);
    }
    return plan;
  }

  private toView(plan: any) {
    return {
      id: plan.id,
      name: plan.name,
      slug: plan.code,
      description: undefined, // no backing column
      priceMonthly: plan.priceMonthlyCents,
      priceYearly: 0, // no backing column — see report; NOT priceMonthly * 12, that would imply a real discount that doesn't exist
      currency: 'EUR', // no backing column; documented platform default
      isActive: plan.isActive,
      isPublic: true, // no backing column; documented default
      moduleKeys: this.normalizeFeatures(plan.features),
      limits: {
        maxLocations: null,
        maxPosDevices: null,
        maxKdsDevices: null,
        maxOwnerMobileUsers: null,
      }, // no limits columns on `plans` yet
      version: 1, // no optimistic-concurrency column on `plans`
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
    };
  }
}
