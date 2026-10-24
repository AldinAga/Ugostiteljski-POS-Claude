import { BadRequestException } from '@nestjs/common';
import * as drizzle from 'drizzle-orm';
import * as schema from '../../database/schema';
import { TableService } from './table.service';

// Spy on the real operators (not replace them) so the tenant-scoping test can see which
// column/value pairs the service built its predicates from.
jest.mock('drizzle-orm', () => {
  const actual = jest.requireActual('drizzle-orm');
  return { ...actual, eq: jest.fn(actual.eq), inArray: jest.fn(actual.inArray) };
});

/**
 * Drizzle-style chainable fake. It records what was handed to `.values()` / `.set()` so a
 * test can assert what would be written, and answers selects (the area lookup in `create`)
 * with `selectResult`.
 */
function makeDb(opts: { selectResult?: unknown[]; returnRow?: Record<string, unknown> } = {}) {
  const writes: { values?: any; set?: any } = {};
  const obj: any = {
    from: () => obj,
    innerJoin: () => obj,
    where: () => obj,
    limit: () => Promise.resolve(opts.selectResult ?? [{ id: 'area-1' }]),
    values: (v: any) => {
      writes.values = v;
      return obj;
    },
    set: (v: any) => {
      writes.set = v;
      return obj;
    },
    returning: () =>
      Promise.resolve([
        { ...(opts.returnRow ?? {}), ...(writes.values ?? {}), ...(writes.set ?? {}) },
      ]),
  };
  const db = {
    select: jest.fn(() => obj),
    insert: jest.fn(() => obj),
    update: jest.fn(() => obj),
  };
  return { db, writes };
}

const TENANT = 'tenant-A';
const AREA = '11111111-1111-4111-8111-111111111111';

describe('TableService name handling', () => {
  it('stores NULL when the name is cleared on update (null)', async () => {
    const { db, writes } = makeDb();
    const service = new TableService(db);
    await service.update('t1', { name: null } as any, TENANT);
    expect(writes.set).toHaveProperty('name', null);
  });

  it('stores NULL when the name is cleared to an empty / blank string', async () => {
    const { db, writes } = makeDb();
    const service = new TableService(db);
    await service.update('t1', { name: '   ' } as any, TENANT);
    expect(writes.set.name).toBeNull();
  });

  it('leaves the stored name alone when name is not part of the update', async () => {
    const { db, writes } = makeDb();
    const service = new TableService(db);
    await service.update('t1', { capacity: 6 }, TENANT);
    expect(writes.set).not.toHaveProperty('name');
  });

  it('trims a real name and keeps it', async () => {
    const { db, writes } = makeDb();
    const service = new TableService(db);
    await service.update('t1', { name: '  Terasa 1 ' }, TENANT);
    expect(writes.set.name).toBe('Terasa 1');
  });

  it('stores NULL on create when the name is blank', async () => {
    const { db, writes } = makeDb();
    const service = new TableService(db);
    await service.create({ areaId: AREA, number: 3, name: '' }, TENANT);
    expect(writes.values.name).toBeNull();
  });
});

describe('TableService settings.size validation', () => {
  const update = (settings: Record<string, unknown>, stored?: Record<string, unknown>) => {
    const { db, writes } = makeDb(stored ? { selectResult: [{ settings: stored }] } : {});
    const service = new TableService(db);
    return { run: () => service.update('t1', { settings }, TENANT), writes };
  };

  it('accepts a size inside the bounds and stores it untouched', async () => {
    const { run, writes } = update({ shape: 'rectangle', size: { w: 200, h: 100 } });
    await run();
    expect(writes.set.settings).toEqual({ shape: 'rectangle', size: { w: 200, h: 100 } });
  });

  it('accepts settings without a size (defaults apply)', async () => {
    const { run, writes } = update({ shape: 'square' });
    await run();
    expect(writes.set.settings).toEqual({ shape: 'square' });
  });

  it('keeps unrelated settings keys intact', async () => {
    const { run, writes } = update({
      shape: 'round',
      size: { w: 100, h: 100 },
      futureFlag: { a: 1 },
    });
    await run();
    expect(writes.set.settings).toEqual({
      shape: 'round',
      size: { w: 100, h: 100 },
      futureFlag: { a: 1 },
    });
  });

  it.each([
    ['too small (round)', { shape: 'round', size: { w: 10, h: 10 } }],
    ['too big (round)', { shape: 'round', size: { w: 900, h: 900 } }],
    ['width too big (rectangle)', { shape: 'rectangle', size: { w: 500, h: 70 } }],
    ['height too small (rectangle)', { shape: 'rectangle', size: { w: 128, h: 5 } }],
    ['string number', { shape: 'square', size: { w: '100', h: 100 } }],
    ['missing h', { shape: 'square', size: { w: 100 } }],
    ['NaN', { shape: 'square', size: { w: NaN, h: 100 } }],
    ['Infinity', { shape: 'square', size: { w: Infinity, h: 100 } }],
    ['size is not an object', { shape: 'square', size: 100 }],
    ['size is null', { shape: 'square', size: null }],
    ['round with w different from h', { shape: 'round', size: { w: 100, h: 120 } }],
  ])('rejects %s with a Serbian 400', async (_name, settings) => {
    const { run, writes } = update(settings);
    await expect(run()).rejects.toBeInstanceOf(BadRequestException);
    await expect(run()).rejects.toThrow(/Veličin|Širina|prečnik/);
    expect(writes.set).toBeUndefined();
  });

  it('applies the same validation on create', async () => {
    const { db } = makeDb();
    const service = new TableService(db);
    await expect(
      service.create(
        { areaId: AREA, number: 1, settings: { shape: 'round', size: { w: 100, h: 130 } } },
        TENANT
      )
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('lets a round table through with equal sides (boundary values included)', async () => {
    for (const d of [42, 84, 252]) {
      const { run } = update({ shape: 'round', size: { w: d, h: d } });
      await expect(run()).resolves.toBeDefined();
    }
  });
});

describe('TableService settings.size against the STORED shape', () => {
  const update = (settings: Record<string, unknown>, stored?: Record<string, unknown>) => {
    const { db, writes } = makeDb({ selectResult: [{ settings: stored }] });
    const service = new TableService(db);
    return { run: () => service.update('t1', { settings }, TENANT), writes };
  };

  it('rejects a size that breaks the stored round shape when the payload omits the shape', async () => {
    const { run, writes } = update({ size: { w: 100, h: 60 } }, { shape: 'round' });
    await expect(run()).rejects.toBeInstanceOf(BadRequestException);
    expect(writes.set).toBeUndefined();
  });

  it('holds the size to the bounds of the stored shape, not the widest range', async () => {
    // 300 wide is legal for a rectangle but far beyond a square's 252.
    const { run } = update({ size: { w: 300, h: 80 } }, { shape: 'square' });
    await expect(run()).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts the same size when the stored shape allows it', async () => {
    const { run, writes } = update({ size: { w: 300, h: 80 } }, { shape: 'rectangle' });
    await run();
    expect(writes.set.settings).toEqual({ size: { w: 300, h: 80 } });
  });

  it('keeps a legacy shapeless table shapeless: no shape is invented, widest range applies', async () => {
    const { run, writes } = update({ size: { w: 300, h: 80 } }, {});
    await run();
    expect(writes.set.settings).toEqual({ size: { w: 300, h: 80 } });
    expect(writes.set.settings).not.toHaveProperty('shape');
  });

  it('lets a shape in the payload win over the stored one', async () => {
    const { run } = update({ shape: 'rectangle', size: { w: 300, h: 80 } }, { shape: 'round' });
    await expect(run()).resolves.toBeDefined();
  });

  it('stores exactly {w,h}: stray keys inside size are dropped', async () => {
    const { run, writes } = update({ shape: 'square', size: { w: 100, h: 100, junk: 'x' } });
    await run();
    expect(writes.set.settings.size).toEqual({ w: 100, h: 100 });
  });

  it('scopes the stored-shape read to the caller tenant, like the update itself', async () => {
    jest.clearAllMocks();
    const { run } = update({ size: { w: 100, h: 100 } }, { shape: 'round' });
    await run();
    // One tenant-area predicate for the stored-shape read, one for the update.
    expect(drizzle.inArray).toHaveBeenCalledTimes(2);
    for (const call of (drizzle.inArray as jest.Mock).mock.calls) {
      expect(call[0]).toBe(schema.tables.areaId);
    }
    expect(drizzle.eq).toHaveBeenCalledWith(schema.locations.tenantId, TENANT);
  });

  it('does not look the stored row up when the payload carries no size', async () => {
    const { db } = makeDb();
    const service = new TableService(db);
    await service.update('t1', { settings: { shape: 'round' } }, TENANT);
    // Only the tenant-area subquery selects; no extra read of the table row.
    expect(db.select).toHaveBeenCalledTimes(1);
  });
});

describe('TableService tenant scoping', () => {
  beforeEach(() => jest.clearAllMocks());

  it('still builds the tenant subquery from the caller tenant id on update', async () => {
    const { db } = makeDb();
    const service = new TableService(db);
    await service.update('t1', { name: null } as any, TENANT);
    expect(drizzle.eq).toHaveBeenCalledWith(schema.locations.tenantId, TENANT);
    expect(drizzle.inArray).toHaveBeenCalledWith(schema.tables.areaId, expect.anything());
  });
});
