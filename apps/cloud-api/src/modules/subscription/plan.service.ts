import { Injectable, Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, asc } from 'drizzle-orm';

@Injectable()
export class PlanService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async create(data: {
    code: string;
    name: string;
    priceMonthlyCents: number;
    features?: Record<string, unknown>;
  }) {
    const [plan] = await this.db
      .insert(schema.plans)
      .values({
        id: crypto.randomUUID(),
        code: data.code,
        name: data.name,
        priceMonthlyCents: data.priceMonthlyCents,
        features: data.features ?? {},
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return plan;
  }

  async findById(id: string) {
    const [plan] = await this.db
      .select()
      .from(schema.plans)
      .where(eq(schema.plans.id, id))
      .limit(1);
    return plan;
  }

  async findByCode(code: string) {
    const [plan] = await this.db
      .select()
      .from(schema.plans)
      .where(eq(schema.plans.code, code))
      .limit(1);
    return plan;
  }

  async listAll(activeOnly = false) {
    const where = activeOnly ? eq(schema.plans.isActive, true) : undefined;
    const query = this.db.select().from(schema.plans).orderBy(asc(schema.plans.priceMonthlyCents));
    return where ? query.where(where) : query;
  }

  async getActivePlans() {
    return this.listAll(true);
  }
}
