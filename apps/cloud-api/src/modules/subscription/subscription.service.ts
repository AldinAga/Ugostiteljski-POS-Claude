import { Injectable, Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc, lte } from 'drizzle-orm';

@Injectable()
export class SubscriptionService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async create(data: { tenantId: string; planId: string; status?: string; currentPeriodStart?: Date; currentPeriodEnd?: Date; trialEnd?: Date }) {
    const [subscription] = await this.db
      .insert(schema.subscriptions)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
        planId: data.planId,
        status: (data.status || 'active') as any,
        currentPeriodStart: data.currentPeriodStart ?? new Date(),
        currentPeriodEnd: data.currentPeriodEnd ?? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        trialEnd: data.trialEnd,
        cancelAtPeriodEnd: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return subscription;
  }

  async findById(id: string) {
    const [subscription] = await this.db.select().from(schema.subscriptions).where(eq(schema.subscriptions.id, id)).limit(1);
    return subscription;
  }

  async findByTenant(tenantId: string) {
    return this.db
      .select()
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.tenantId, tenantId))
      .orderBy(desc(schema.subscriptions.createdAt));
  }

  async getCurrentForTenant(tenantId: string) {
    const [subscription] = await this.db
      .select()
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.tenantId, tenantId))
      .orderBy(desc(schema.subscriptions.createdAt))
      .limit(1);
    return subscription;
  }

  async updatePlan(id: string, planId: string) {
    const [subscription] = await this.db
      .update(schema.subscriptions)
      .set({ planId, updatedAt: new Date() })
      .where(eq(schema.subscriptions.id, id))
      .returning();
    return subscription;
  }

  async cancelAtPeriodEnd(id: string) {
    const [subscription] = await this.db
      .update(schema.subscriptions)
      .set({ cancelAtPeriodEnd: true, updatedAt: new Date() })
      .where(eq(schema.subscriptions.id, id))
      .returning();
    return subscription;
  }

  async setStatus(id: string, status: string) {
    const [subscription] = await this.db
      .update(schema.subscriptions)
      .set({ status: status as any, updatedAt: new Date() })
      .where(eq(schema.subscriptions.id, id))
      .returning();
    return subscription;
  }

  /**
   * Check for subscriptions whose period has ended and mark them suspended.
   */
  async checkExpiry(): Promise<number> {
    const expired = await this.db
      .select()
      .from(schema.subscriptions)
      .where(
        and(
          eq(schema.subscriptions.status, 'active' as any),
          lte(schema.subscriptions.currentPeriodEnd, new Date()),
        ),
      );

    for (const sub of expired) {
      await this.db
        .update(schema.subscriptions)
        .set({ status: 'suspended' as any, updatedAt: new Date() })
        .where(eq(schema.subscriptions.id, sub.id));
    }
    return expired.length;
  }
}
