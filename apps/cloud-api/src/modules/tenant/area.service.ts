import { Injectable, NotFoundException } from '@nestjs/common';
import { Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, desc, asc } from 'drizzle-orm';

@Injectable()
export class AreaService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async create(data: {
    locationId: string;
    name: string;
    code: string;
    type?: string;
    displayOrder?: number;
    settings?: Record<string, unknown>;
  }) {
    const location = await this.db.query.locations.findFirst({
      where: (fields: any, { eq }: any) => eq(fields.id, data.locationId),
    });

    if (!location) {
      throw new NotFoundException('Location not found');
    }

    const [area] = await this.db
      .insert(schema.areas)
      .values({
        id: crypto.randomUUID(),
        locationId: data.locationId,
        name: data.name,
        code: data.code,
        type: data.type || 'dining_room',
        displayOrder: data.displayOrder || 0,
        settings: data.settings || {},
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return area;
  }

  async findById(id: string) {
    const [area] = await this.db
      .select()
      .from(schema.areas)
      .where(eq(schema.areas.id, id))
      .limit(1);
    return area;
  }

  async findByLocation(locationId: string) {
    return this.db
      .select()
      .from(schema.areas)
      .where(and(eq(schema.areas.locationId, locationId), eq(schema.areas.isActive, true)))
      .orderBy(asc(schema.areas.displayOrder), asc(schema.areas.name));
  }

  async findAll() {
    return this.db.select().from(schema.areas).orderBy(desc(schema.areas.createdAt));
  }

  async update(
    id: string,
    data: Partial<{
      name: string;
      code: string;
      type: string;
      displayOrder: number;
      settings: Record<string, unknown>;
      isActive: boolean;
    }>
  ) {
    const [area] = await this.db
      .update(schema.areas)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(schema.areas.id, id))
      .returning();
    return area;
  }

  async delete(id: string) {
    await this.db
      .update(schema.areas)
      .set({ isActive: false, updatedAt: new Date() })
      .where(eq(schema.areas.id, id));
  }
}
