import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as schema from '../../database/schema';
import { asc, eq } from 'drizzle-orm';
import { ALL_MODULES } from '@pos/module-registry';
import { normalizePlanFeatures } from '../subscription/plan-features';

/** Postgres `foreign_key_violation` — same convention as CatalogService/OrderService's PG_UNIQUE_VIOLATION. */
const PG_FOREIGN_KEY_VIOLATION = '23503';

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
    const rows = await this.db
      .select()
      .from(schema.plans)
      .orderBy(asc(schema.plans.priceMonthlyCents));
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

    const [plan] = await this.db
      .update(schema.plans)
      .set(patch)
      .where(eq(schema.plans.id, id))
      .returning();
    return this.toView(plan);
  }

  /**
   * `subscriptions.plan_id` references `plans.id` with `onDelete: 'restrict'`, so deleting a
   * plan that is still assigned to any tenant raises a Postgres foreign_key_violation (23503).
   * Uncaught, that surfaces as a 500 with the raw DB error text; translated here into a 409 so
   * the operator is told the real reason — reassign the affected tenants first.
   *
   * Deliberately NOT a pre-flight `SELECT ... FROM subscriptions WHERE plan_id = ?` check:
   * that would be a TOCTOU race (a subscription can be created between the check and the
   * DELETE). The FK constraint is the authoritative, race-free guard; this only maps its
   * error onto the right HTTP status.
   */
  async delete(id: string): Promise<void> {
    await this.findOrThrow(id);
    try {
      await this.db.delete(schema.plans).where(eq(schema.plans.id, id));
    } catch (error) {
      if (this.isForeignKeyViolation(error)) {
        throw new ConflictException(
          `Plan ${id} is still assigned to one or more subscriptions and cannot be deleted. Move those tenants to another plan first.`
        );
      }
      throw error;
    }
  }

  /** Drizzle re-throws the underlying node-postgres error, but unwrap `cause` too in case it is wrapped. */
  private isForeignKeyViolation(err: any): boolean {
    if (!err || typeof err !== 'object') return false;
    return (
      err.code === PG_FOREIGN_KEY_VIOLATION || (err.cause as any)?.code === PG_FOREIGN_KEY_VIOLATION
    );
  }

  /** Returns the raw DB row (features normalized to an array), for callers that need real feature keys — e.g. entitlement issuance. */
  async findRawById(id: string) {
    const plan = await this.findOrThrow(id);
    return { ...plan, features: this.normalizeFeatures(plan.features) };
  }

  private validateFeatures(features: string[] | undefined): string[] {
    const normalized = features ?? [];
    // `hasOwnProperty`, not `in`: `in` walks the prototype chain, so '__proto__'/'toString'/
    // 'constructor' would pass as real module keys and end up persisted in plans.features.
    const unknown = normalized.filter(
      (key) => !Object.prototype.hasOwnProperty.call(ALL_MODULES, key)
    );
    if (unknown.length > 0) {
      throw new BadRequestException(`Unknown module key(s) in features: ${unknown.join(', ')}`);
    }
    return normalized;
  }

  private normalizeFeatures(features: unknown): string[] {
    // Rows hold either the canonical key array or an object map (legacy seed plans,
    // the old PlanService); plan-features.ts is the one place that reconciles them.
    return normalizePlanFeatures(features);
  }

  private async findOrThrow(id: string) {
    const [plan] = await this.db
      .select()
      .from(schema.plans)
      .where(eq(schema.plans.id, id))
      .limit(1);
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
