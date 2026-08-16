import { Injectable } from '@nestjs/common';
import { Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, desc } from 'drizzle-orm';
import { randomUUID } from 'crypto';

@Injectable()
export class TenantService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async create(data: { name: string; slug: string; branding?: Record<string, unknown> }) {
    const id = randomUUID();
    const [tenant] = await this.db
      .insert(schema.tenants)
      .values({
        id,
        name: data.name,
        slug: data.slug,
        branding: data.branding ?? {},
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return tenant;
  }

  async findById(id: string) {
    const [tenant] = await this.db
      .select()
      .from(schema.tenants)
      .where(eq(schema.tenants.id, id))
      .limit(1);
    return tenant;
  }

  async findBySlug(slug: string) {
    const [tenant] = await this.db
      .select()
      .from(schema.tenants)
      .where(eq(schema.tenants.slug, slug))
      .limit(1);
    return tenant;
  }

  async findAll() {
    return this.db
      .select()
      .from(schema.tenants)
      .orderBy(desc(schema.tenants.createdAt));
  }

  async update(id: string, data: Partial<{ name: string; branding: Record<string, unknown>; status: 'active' | 'suspended' }>) {
    const [tenant] = await this.db
      .update(schema.tenants)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(schema.tenants.id, id))
      .returning();
    return tenant;
  }

  async delete(id: string) {
    await this.db
      .update(schema.tenants)
      .set({ status: 'suspended', updatedAt: new Date() })
      .where(eq(schema.tenants.id, id));
  }
}