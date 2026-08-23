import { Injectable, NotFoundException } from '@nestjs/common';
import { Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { eq, and, asc } from 'drizzle-orm';

@Injectable()
export class TableService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  async create(data: {
    areaId: string;
    number: number;
    name?: string;
    capacity?: number;
    status?: string;
    position?: Record<string, unknown>;
    settings?: Record<string, unknown>;
  }) {
    const area = await this.db.query.areas.findFirst({
      where: (fields: any, { eq }: any) => eq(fields.id, data.areaId),
    });

    if (!area) {
      throw new NotFoundException('Area not found');
    }

    const [table] = await this.db
      .insert(schema.tables)
      .values({
        id: crypto.randomUUID(),
        areaId: data.areaId,
        number: data.number,
        name: data.name,
        capacity: data.capacity || 4,
        status: data.status || 'available',
        position: data.position || {},
        settings: data.settings || {},
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning();
    return table;
  }

  async findById(id: string) {
    const [table] = await this.db
      .select()
      .from(schema.tables)
      .where(eq(schema.tables.id, id))
      .limit(1);
    return table;
  }

  async findByArea(areaId: string, activeOnly = false) {
    const where = activeOnly
      ? and(eq(schema.tables.areaId, areaId), eq(schema.tables.isActive, true))
      : eq(schema.tables.areaId, areaId);
    return this.db.select().from(schema.tables).where(where).orderBy(asc(schema.tables.number));
  }

  async findByStatus(areaId: string, status: string) {
    return this.db
      .select()
      .from(schema.tables)
      .where(
        and(
          eq(schema.tables.areaId, areaId),
          eq(schema.tables.status, status as any),
          eq(schema.tables.isActive, true)
        )
      )
      .orderBy(asc(schema.tables.number));
  }

  async updateStatus(id: string, status: string) {
    const [table] = await this.db
      .update(schema.tables)
      .set({ status: status as any, updatedAt: new Date() })
      .where(eq(schema.tables.id, id))
      .returning();
    return table;
  }

  async update(
    id: string,
    data: Partial<{
      number: number;
      name: string;
      capacity: number;
      position: Record<string, unknown>;
      settings: Record<string, unknown>;
      isActive: boolean;
    }>
  ) {
    const [table] = await this.db
      .update(schema.tables)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(schema.tables.id, id))
      .returning();
    return table;
  }

  async delete(id: string) {
    await this.db
      .update(schema.tables)
      .set({ isActive: false, updatedAt: new Date() })
      .where(eq(schema.tables.id, id));
  }
}
