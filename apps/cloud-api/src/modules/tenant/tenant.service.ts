import { Injectable, NotFoundException } from '@nestjs/common';
import { Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, desc } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { ObjectStorageService } from '../storage/object-storage.service';

@Injectable()
export class TenantService {
  constructor(
    @Inject('DRIZZLE_DB') private db: any,
    private readonly objectStorage: ObjectStorageService
  ) {}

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
    return this.db.select().from(schema.tenants).orderBy(desc(schema.tenants.createdAt));
  }

  async update(
    id: string,
    data: Partial<{
      name: string;
      branding: Record<string, unknown>;
      status: 'active' | 'suspended';
    }>
  ) {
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

  /**
   * Upload a tenant's logo to object storage and record the resulting
   * object key/URL on the tenant's `branding` jsonb column. This is the
   * first real consumer of ObjectStorageService — the branding column
   * already existed (schema/index.ts) but nothing populated it via a real
   * upload before this.
   */
  async uploadBrandingLogo(
    id: string,
    file: { buffer: Buffer; mimetype: string; originalname: string }
  ) {
    const tenant = await this.findById(id);
    if (!tenant) {
      throw new NotFoundException(`Tenant ${id} not found`);
    }

    const extension = file.originalname.includes('.')
      ? file.originalname.slice(file.originalname.lastIndexOf('.'))
      : '';
    const key = `tenants/${id}/branding/logo-${randomUUID()}${extension}`;

    const uploaded = await this.objectStorage.uploadObject(key, file.buffer, file.mimetype);

    const branding = {
      ...(tenant.branding ?? {}),
      logoKey: uploaded.key,
      logoUrl: uploaded.url,
    };

    const [updated] = await this.db
      .update(schema.tenants)
      .set({ branding, updatedAt: new Date() })
      .where(eq(schema.tenants.id, id))
      .returning();

    return updated;
  }

  /** Same shape as uploadBrandingLogo, for the per-tenant guest-web menu background image. */
  async uploadBrandingBackground(
    id: string,
    file: { buffer: Buffer; mimetype: string; originalname: string }
  ) {
    const tenant = await this.findById(id);
    if (!tenant) {
      throw new NotFoundException(`Tenant ${id} not found`);
    }

    const extension = file.originalname.includes('.')
      ? file.originalname.slice(file.originalname.lastIndexOf('.'))
      : '';
    const key = `tenants/${id}/branding/background-${randomUUID()}${extension}`;

    const uploaded = await this.objectStorage.uploadObject(key, file.buffer, file.mimetype);

    const branding = {
      ...(tenant.branding ?? {}),
      backgroundImageKey: uploaded.key,
      backgroundImageUrl: uploaded.url,
    };

    const [updated] = await this.db
      .update(schema.tenants)
      .set({ branding, updatedAt: new Date() })
      .where(eq(schema.tenants.id, id))
      .returning();

    return updated;
  }
}
