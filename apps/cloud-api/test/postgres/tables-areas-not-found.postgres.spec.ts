import { NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { AreaService } from '../../src/modules/tenant/area.service';
import { TableService } from '../../src/modules/tenant/table.service';
import { TableController } from '../../src/modules/tenant/table.controller';
import { AreaController } from '../../src/modules/tenant/area.controller';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * A foreign id must surface as 404, not as an empty 200 / silent 204, and the
 * guest QR token must never be signed for a table the caller does not own.
 *
 * Real SQL on purpose: the tenant scope is an `IN (subquery)` that the in-memory
 * doubles in this repo cannot evaluate, so a double would pass with the scope
 * deleted. Every foreign-id assertion also re-reads the victim row, because a
 * rejected promise alone does not prove nothing was written.
 */
describe('Tables and areas — foreign id is 404 (real SQL)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let areas: AreaService;
  let tables: TableService;
  let tableController: TableController;
  let areaController: AreaController;
  const signTableToken = jest.fn((id: string) => `signed:${id}`);

  interface Seed {
    tenantId: string;
    areaId: string;
    tableId: string;
  }
  let a: Seed;
  let b: Seed;

  async function seed(label: string): Promise<Seed> {
    const suffix = `${label}-${Date.now()}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${label}`, slug: `nf-${suffix}` })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${label}`, isDefault: true })
      .returning();
    const [loc] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: le.id,
        name: `L ${label}`,
        code: `nf-${suffix}`,
      })
      .returning();
    const [area] = await db
      .insert(schema.areas)
      .values({ locationId: loc.id, name: `Area ${label}`, code: `nf-${suffix}` })
      .returning();
    const [table] = await db
      .insert(schema.tables)
      .values({ areaId: area.id, number: 1, name: `Sto ${label}`, status: 'available' })
      .returning();
    return { tenantId: tenant.id, areaId: area.id, tableId: table.id };
  }

  const tableRow = async (id: string) =>
    (await db.select().from(schema.tables).where(eq(schema.tables.id, id)))[0];
  const areaRow = async (id: string) =>
    (await db.select().from(schema.areas).where(eq(schema.areas.id, id)))[0];

  beforeAll(async () => {
    db = await getPostgresTestDb();
    areas = new AreaService(db);
    tables = new TableService(db);
    tableController = new TableController(tables, { signTableToken } as any);
    areaController = new AreaController(areas);
    a = await seed('a');
    b = await seed('b');
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });
  beforeEach(() => signTableToken.mockClear());

  describe('tables', () => {
    it('findById of a foreign table throws 404, own succeeds', async () => {
      await expect(tables.findById(b.tableId, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );
      await expect(tables.findById(b.tableId, b.tenantId)).resolves.toMatchObject({
        id: b.tableId,
      });
    });

    it('updateStatus of a foreign table throws 404 and changes nothing', async () => {
      await expect(tables.updateStatus(b.tableId, 'occupied', a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );
      expect((await tableRow(b.tableId)).status).toBe('available');
      await expect(tables.updateStatus(a.tableId, 'occupied', a.tenantId)).resolves.toMatchObject({
        status: 'occupied',
      });
    });

    it('update of a foreign table throws 404 and changes nothing', async () => {
      await expect(tables.update(b.tableId, { name: 'X' }, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );
      expect((await tableRow(b.tableId)).name).toBe('Sto b');
      await expect(tables.update(a.tableId, { name: 'Moj' }, a.tenantId)).resolves.toMatchObject({
        name: 'Moj',
      });
    });

    it('delete of a foreign table throws 404 and leaves it active; own is deactivated', async () => {
      await expect(tables.delete(b.tableId, a.tenantId)).rejects.toBeInstanceOf(NotFoundException);
      expect((await tableRow(b.tableId)).isActive).toBe(true);
      await expect(tables.delete(a.tableId, a.tenantId)).resolves.toBeUndefined();
      expect((await tableRow(a.tableId)).isActive).toBe(false);
    });

    it('list methods never return a foreign tenant row', async () => {
      await expect(tables.findByArea(b.areaId, a.tenantId)).resolves.toEqual([]);
      await expect(tables.findByStatus(b.areaId, 'available', a.tenantId)).resolves.toEqual([]);
    });

    it('qr-token for a foreign table is 404 and nothing is signed', async () => {
      await expect(
        tableController.getQrToken(b.tableId, { tenantId: a.tenantId })
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(signTableToken).not.toHaveBeenCalled();
    });

    it('qr-token for an own table is signed', async () => {
      await expect(
        tableController.getQrToken(b.tableId, { tenantId: b.tenantId })
      ).resolves.toEqual({ token: `signed:${b.tableId}` });
      expect(signTableToken).toHaveBeenCalledWith(b.tableId);
    });

    it('controller findById/update/updateStatus/delete of a foreign table reject with 404', async () => {
      const req = { tenantId: a.tenantId };
      await expect(tableController.findById(b.tableId, req)).rejects.toBeInstanceOf(
        NotFoundException
      );
      await expect(
        tableController.update(b.tableId, { name: 'X' } as any, req)
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        tableController.updateStatus(b.tableId, { status: 'occupied' } as any, req)
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(tableController.delete(b.tableId, req)).rejects.toBeInstanceOf(
        NotFoundException
      );
    });
  });

  describe('areas', () => {
    it('findById of a foreign area throws 404, own succeeds', async () => {
      await expect(areas.findById(b.areaId, a.tenantId)).rejects.toBeInstanceOf(NotFoundException);
      await expect(areas.findById(b.areaId, b.tenantId)).resolves.toMatchObject({ id: b.areaId });
    });

    it('update of a foreign area throws 404 and changes nothing; own works', async () => {
      await expect(areas.update(b.areaId, { name: 'X' }, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );
      expect((await areaRow(b.areaId)).name).toBe('Area b');
      await expect(areas.update(a.areaId, { name: 'Moja' }, a.tenantId)).resolves.toMatchObject({
        name: 'Moja',
      });
    });

    it('delete of a foreign area throws 404 and leaves it active; own is deactivated', async () => {
      await expect(areas.delete(b.areaId, a.tenantId)).rejects.toBeInstanceOf(NotFoundException);
      expect((await areaRow(b.areaId)).isActive).toBe(true);
      await expect(areas.delete(a.areaId, a.tenantId)).resolves.toBeUndefined();
      expect((await areaRow(a.areaId)).isActive).toBe(false);
    });

    it('list methods never return a foreign tenant row', async () => {
      await expect(
        areas.findByLocation('00000000-0000-4000-8000-000000000000', a.tenantId)
      ).resolves.toEqual([]);
      const ids = (await areas.findAll(a.tenantId)).map((r: { id: string }) => r.id);
      expect(ids).not.toContain(b.areaId);
    });

    it('controller findById/update/delete of a foreign area reject with 404', async () => {
      const req = { tenantId: a.tenantId };
      await expect(areaController.findById(b.areaId, req)).rejects.toBeInstanceOf(
        NotFoundException
      );
      await expect(
        areaController.update(b.areaId, { name: 'X' } as any, req)
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(areaController.delete(b.areaId, req)).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
