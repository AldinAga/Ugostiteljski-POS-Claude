jest.mock('drizzle-orm', () => {
  const actual = jest.requireActual('drizzle-orm');
  // `jest.fn(actual.sql)` wraps the call behavior only — `sql` is a tagged-
  // template function with static helpers (`.join`, `.raw`, ...) attached
  // directly on the function object, which a plain `jest.fn()` wrapper does
  // NOT carry over. Copy them explicitly so `sql.join(...)` (used by the
  // KDS SLA breach query's VALUES-list construction) still works on the mock.
  const sqlMock = jest.fn(actual.sql) as any;
  Object.assign(sqlMock, actual.sql);
  return {
    ...actual,
    eq: jest.fn(actual.eq),
    gte: jest.fn(actual.gte),
    lte: jest.fn(actual.lte),
    sql: sqlMock,
  };
});

import { AnalyticsService } from './analytics.service';
import * as schema from '../../database/schema';
import { eq, gte, lte, sql } from 'drizzle-orm';

type Row = Record<string, any>;

/**
 * Generički mock za `db.select({...}).from(table)[.innerJoin()][.leftJoin()]
 * .where(...)[.groupBy(...)][.orderBy(...)]` lanac. Koji redovi se vraćaju
 * zavisi od tabele prosleđene u `.from()` (isti obrazac kao u
 * kds.service.spec.ts), a `.where()` poziv se beleži radi provere filtera.
 */
function makeDb(fixtures: (table: any) => Row[], capturedWhere: any[] = []) {
  const db: any = {
    select: jest.fn(() => ({
      from: jest.fn((table: any) => {
        const rows = fixtures(table);
        const p = Promise.resolve(rows);
        const chain: any = {
          then: p.then.bind(p),
          catch: p.catch.bind(p),
          finally: p.finally.bind(p),
          innerJoin: jest.fn(() => chain),
          leftJoin: jest.fn(() => chain),
          where: jest.fn((predicate: any) => {
            capturedWhere.push(predicate);
            return chain;
          }),
          groupBy: jest.fn(() => chain),
          orderBy: jest.fn(() => chain),
        };
        return chain;
      }),
    })),
  };
  return db;
}

describe('AnalyticsService', () => {
  beforeEach(() => {
    (eq as jest.Mock).mockClear();
    (gte as jest.Mock).mockClear();
    (lte as jest.Mock).mockClear();
    (sql as unknown as jest.Mock).mockClear();
  });

  describe('dailySales', () => {
    it('spaja agregate narudžbi i plaćanja po businessDate', async () => {
      const db = makeDb((table: any) => {
        if (table === schema.orders) {
          return [
            {
              businessDate: '2026-08-10',
              orderCount: 3,
              taxMinor: 300,
              discountMinor: 50,
              tipMinor: 100,
            },
            {
              businessDate: '2026-08-11',
              orderCount: 2,
              taxMinor: 200,
              discountMinor: 0,
              tipMinor: 0,
            },
          ];
        }
        if (table === schema.payments) {
          // Namerno nema reda za 08-11 -> taj dan treba da ima grossRevenueMinor 0.
          return [{ businessDate: '2026-08-10', grossRevenueMinor: 5000 }];
        }
        return [];
      });
      const service = new AnalyticsService(db);

      const rows = await service.dailySales({ locationId: 'loc-1', tenantId: 't1' });

      expect(rows).toEqual([
        {
          businessDate: '2026-08-10',
          orderCount: 3,
          grossRevenueMinor: 5000,
          nonFiscalRevenueMinor: 0,
          nonFiscalOrderCount: 0,
          taxMinor: 300,
          discountMinor: 50,
          tipMinor: 100,
        },
        {
          businessDate: '2026-08-11',
          orderCount: 2,
          grossRevenueMinor: 0,
          nonFiscalRevenueMinor: 0,
          nonFiscalOrderCount: 0,
          taxMinor: 200,
          discountMinor: 0,
          tipMinor: 0,
        },
      ]);
    });

    it('primenjuje opseg datuma (from/to) preko gte/lte na orders.businessDate', async () => {
      const db = makeDb(() => []);
      const service = new AnalyticsService(db);

      await service.dailySales({
        locationId: 'loc-1',
        tenantId: 't1',
        from: '2026-08-01',
        to: '2026-08-31',
      });

      expect(gte).toHaveBeenCalledWith(schema.orders.businessDate, '2026-08-01');
      expect(lte).toHaveBeenCalledWith(schema.orders.businessDate, '2026-08-31');
    });

    it('ne poziva gte/lte kada from/to nisu prosleđeni', async () => {
      const db = makeDb(() => []);
      const service = new AnalyticsService(db);

      await service.dailySales({ locationId: 'loc-1', tenantId: 't1' });

      expect(gte).not.toHaveBeenCalled();
      expect(lte).not.toHaveBeenCalled();
    });

    it('isključuje voided/cancelled narudžbe iz agregata narudžbi', async () => {
      const db = makeDb(() => []);
      const service = new AnalyticsService(db);

      await service.dailySales({ locationId: 'loc-1', tenantId: 't1' });

      // Servis gradi `sql\`${orders.status} <> ${status}\`` po isključenom statusu;
      // šablon ima dve interpolacije (kolona, pa vrednost status-a), pa je
      // vrednost treći element poziva (posle strings niza i kolone).
      const excludedValues = (sql as unknown as jest.Mock).mock.calls
        .filter((args: any[]) => args.length === 3)
        .map((args: any[]) => args[2]);
      expect(excludedValues).toEqual(expect.arrayContaining(['voided', 'cancelled']));
    });

    it('filtrira po tenantId kada je prosleđen', async () => {
      const db = makeDb(() => []);
      const service = new AnalyticsService(db);

      await service.dailySales({ locationId: 'loc-1', tenantId: 't1' });

      expect(eq).toHaveBeenCalledWith(schema.orders.tenantId, 't1');
    });
  });

  describe('salesByItem', () => {
    it('agregira količinu i promet po proizvodu, isključuje voided stavke preko SQL predikata', async () => {
      const db = makeDb((table: any) =>
        table === schema.orderItems
          ? [
              { productId: 'p1', productName: 'Pizza', quantitySold: 5, revenueMinor: 5000 },
              { productId: 'p2', productName: 'Cola', quantitySold: 10, revenueMinor: 2000 },
            ]
          : []
      );
      const service = new AnalyticsService(db);

      const rows = await service.salesByItem({ locationId: 'loc-1', tenantId: 't1' });

      // Sortirano po prometu opadajuće.
      expect(rows).toEqual([
        { productId: 'p1', productName: 'Pizza', quantitySold: 5, revenueMinor: 5000 },
        { productId: 'p2', productName: 'Cola', quantitySold: 10, revenueMinor: 2000 },
      ]);

      // salesByItem gradi `sql\`${orderItems.status} <> 'voided'\`` inline (bez
      // parametra) da isključi poništene stavke — proveri da string šablon
      // sadrži tu literalnu isključivost.
      const hasVoidedLiteral = (sql as unknown as jest.Mock).mock.calls.some((args: any[]) =>
        args[0]?.some?.((chunk: string) => chunk.includes("<> 'voided'"))
      );
      expect(hasVoidedLiteral).toBe(true);
    });
  });

  describe('marginByItem', () => {
    /**
     * WHAT THIS HARNESS CAN AND CANNOT PROVE, STATED UP FRONT.
     *
     * `makeDb` returns whatever the fixture function says for a given table and
     * ignores the WHERE clause entirely. So these tests cover the BRANCH LOGIC
     * — which rows come back costed, which come back unknown and why, and how
     * coverage is accounted — and they cover it well, because that logic is
     * pure once the rows are in hand.
     *
     * They cannot prove anything about the SQL. In particular they cannot prove
     * the recipe query is tenant-scoped: delete the predicate and this harness
     * returns the same fixtures, so such a test would pass either way. The C1
     * plan asked for a tenant-scoping test here; it would have been vacuous, so
     * it lives in test/postgres/margin-by-item.postgres.spec.ts instead, where
     * a real database can refuse it, and it is mutation-checked there.
     */
    const SOLD = [
      { productId: 'p-costed', productName: 'Pizza', quantitySold: 4, revenueMinor: 8000 },
      { productId: 'p-no-recipe', productName: 'Cola', quantitySold: 10, revenueMinor: 2000 },
      { productId: 'p-free-garnish', productName: 'Salata', quantitySold: 2, revenueMinor: 1000 },
    ];

    const RECIPES = [
      // Pizza: 0.5 x 3000 + 2 x 250 = 2000 exactly.
      {
        productId: 'p-costed',
        inventoryProductId: 'i-brasno',
        inventoryProductName: 'Brašno',
        quantityPerUnit: '0.500000',
        standardCostMinor: 3000,
      },
      {
        productId: 'p-costed',
        inventoryProductId: 'i-sir',
        inventoryProductName: 'Sir',
        quantityPerUnit: '2.000000',
        standardCostMinor: 250,
      },
      // Salata has a recipe, but one ingredient has never been costed.
      {
        productId: 'p-free-garnish',
        inventoryProductId: 'i-zelena-salata',
        inventoryProductName: 'Zelena salata',
        quantityPerUnit: '1.000000',
        standardCostMinor: 0,
      },
    ];

    function makeMarginDb() {
      return makeDb((table: any) => {
        if (table === schema.orderItems) return SOLD;
        if (table === schema.productIngredients) return RECIPES;
        return [];
      });
    }

    it('costs a product whose recipe is fully costed', async () => {
      const service = new AnalyticsService(makeMarginDb());

      const result = await service.marginByItem({ locationId: 'loc-1', tenantId: 't1' });
      const costed = result.rows.find((r) => r.productId === 'p-costed')!;

      expect(costed.cogsMinor).toBe(8000);
      expect(costed.marginMinor).toBe(0);
      expect(costed.costUnknownReason).toBeUndefined();
    });

    it('reports a product with no recipe as unknown, never as free', async () => {
      const service = new AnalyticsService(makeMarginDb());

      const result = await service.marginByItem({ locationId: 'loc-1', tenantId: 't1' });
      const uncosted = result.rows.find((r) => r.productId === 'p-no-recipe')!;

      // Not 0, and therefore not a 100% margin. A fabricated margin reads as
      // excellent news, which is the worst way for a number to be wrong.
      expect(uncosted.cogsMinor).toBeNull();
      expect(uncosted.marginMinor).toBeNull();
      expect(uncosted.costUnknownReason).toBe('no-recipe');
    });

    it('names the ingredient that has no cost, rather than treating it as zero', async () => {
      const service = new AnalyticsService(makeMarginDb());

      const result = await service.marginByItem({ locationId: 'loc-1', tenantId: 't1' });
      const partial = result.rows.find((r) => r.productId === 'p-free-garnish')!;

      expect(partial.cogsMinor).toBeNull();
      expect(partial.costUnknownReason).toBe('ingredient-without-cost');
      // The report has to say WHICH one, or nobody can act on it.
      expect(partial.missingIngredients).toEqual(['Zelena salata']);
    });

    it('reports how much revenue the margin actually covers', async () => {
      const service = new AnalyticsService(makeMarginDb());

      const result = await service.marginByItem({ locationId: 'loc-1', tenantId: 't1' });

      expect(result.coverage).toEqual({
        itemsWithKnownCost: 1,
        itemsWithUnknownCost: 2,
        revenueWithKnownCostMinor: 8000,
        totalRevenueMinor: 11000,
      });
      // The whole point of the coverage block: a margin total over 8000 of
      // 11000 in revenue must not be read as a margin over the range.
      expect(result.coverage.revenueWithKnownCostMinor).toBeLessThan(
        result.coverage.totalRevenueMinor
      );
    });

    it('does not attribute one product recipe to another', async () => {
      // Non-vacuity for the grouping: with every recipe line collapsed onto
      // every product, Cola would acquire Pizza's cost and stop being unknown.
      const service = new AnalyticsService(makeMarginDb());

      const result = await service.marginByItem({ locationId: 'loc-1', tenantId: 't1' });

      expect(result.rows.filter((r) => r.cogsMinor !== null).map((r) => r.productId)).toEqual([
        'p-costed',
      ]);
    });

    it('treats a sold line with no product id as uncostable rather than crashing', async () => {
      // orderItems.productId is nullable — a free-text line has no catalog
      // product and therefore can have no recipe.
      const db = makeDb((table: any) => {
        if (table === schema.orderItems)
          return [
            { productId: null, productName: 'Ručni unos', quantitySold: 1, revenueMinor: 500 },
          ];
        if (table === schema.productIngredients) return RECIPES;
        return [];
      });
      const service = new AnalyticsService(db);

      const result = await service.marginByItem({ locationId: 'loc-1', tenantId: 't1' });

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].cogsMinor).toBeNull();
      expect(result.rows[0].costUnknownReason).toBe('no-recipe');
    });

    it('returns an empty report rather than querying recipes for nothing', async () => {
      const service = new AnalyticsService(makeDb(() => []));

      const result = await service.marginByItem({ locationId: 'loc-1', tenantId: 't1' });

      expect(result.rows).toEqual([]);
      expect(result.coverage).toEqual({
        itemsWithKnownCost: 0,
        itemsWithUnknownCost: 0,
        revenueWithKnownCostMinor: 0,
        totalRevenueMinor: 0,
      });
    });
  });

  describe('salesByEmployee', () => {
    it('agregira broj transakcija i naplaćen iznos po zaposlenom, samo za captured plaćanja', async () => {
      const db = makeDb((table: any) =>
        table === schema.payments
          ? [
              {
                employeeId: 'e1',
                firstName: 'Jelena',
                lastName: 'Jovanović',
                transactionCount: 4,
                totalCapturedMinor: 8000,
              },
              {
                employeeId: 'e2',
                firstName: null,
                lastName: null,
                transactionCount: 10,
                totalCapturedMinor: 20000,
              },
            ]
          : []
      );
      const service = new AnalyticsService(db);

      const rows = await service.salesByEmployee({ locationId: 'loc-1', tenantId: 't1' });

      expect(rows).toEqual([
        { employeeId: 'e2', employeeName: null, transactionCount: 10, totalCapturedMinor: 20000 },
        {
          employeeId: 'e1',
          employeeName: 'Jelena Jovanović',
          transactionCount: 4,
          totalCapturedMinor: 8000,
        },
      ]);
      expect(eq).toHaveBeenCalledWith(schema.payments.status, 'captured');
    });
  });

  describe('toCsv', () => {
    it('generiše CSV za dnevni izveštaj sa zaglavljem i escape-ovanjem', async () => {
      const db = makeDb((table: any) =>
        table === schema.orders
          ? [
              {
                businessDate: '2026-08-10',
                orderCount: 1,
                taxMinor: 10,
                discountMinor: 0,
                tipMinor: 0,
              },
            ]
          : table === schema.payments
            ? [{ businessDate: '2026-08-10', grossRevenueMinor: 100 }]
            : []
      );
      const service = new AnalyticsService(db);

      const { filename, csv } = await service.toCsv('daily', {
        locationId: 'loc-1',
        tenantId: 't1',
      });

      expect(filename).toBe('sales-daily-loc-1.csv');
      const lines = csv.trim().split('\r\n');
      expect(lines[0]).toBe(
        'businessDate,orderCount,grossRevenueMinor,taxMinor,discountMinor,tipMinor'
      );
      expect(lines[1]).toBe('2026-08-10,1,100,10,0,0');
    });

    it('escape-uje vrednosti sa zarezom/navodnicima u CSV-u (by-item izveštaj)', async () => {
      const db = makeDb((table: any) =>
        table === schema.orderItems
          ? [
              {
                productId: 'p1',
                productName: 'Pizza, "Special"',
                quantitySold: 2,
                revenueMinor: 1000,
              },
            ]
          : []
      );
      const service = new AnalyticsService(db);

      const { csv } = await service.toCsv('by-item', { locationId: 'loc-1', tenantId: 't1' });
      const lines = csv.trim().split('\r\n');
      expect(lines[1]).toBe('p1,"Pizza, ""Special""",2,1000');
    });

    it.each(['=cmd', '+cmd', '-cmd', '@cmd'])(
      'neutrališe string koji počinje sa "%s" tab-prefiksom, ali BROJ koji počinje istim znakom ostaje numerički',
      async (triggerString) => {
        const db = makeDb((table: any) =>
          table === schema.orderItems
            ? [{ productId: 'p1', productName: triggerString, quantitySold: 1, revenueMinor: -100 }]
            : []
        );
        const service = new AnalyticsService(db);

        const { csv } = await service.toCsv('by-item', { locationId: 'loc-1', tenantId: 't1' });
        const lines = csv.trim().split('\r\n');
        // productName (string) je tab-prefiksovan; revenueMinor=-100 (broj) OSTAJE '-100', ne '\t-100'.
        expect(lines[1]).toBe(`p1,\t${triggerString},1,-100`);
      }
    );
  });

  describe('toXlsx', () => {
    it('generiše XLSX radnu svesku sa zaglavljem, tačnim brojem redova i numerički tipiziranim ćelijama', async () => {
      const db = makeDb((table: any) =>
        table === schema.orders
          ? [
              {
                businessDate: '2026-08-10',
                orderCount: 1,
                taxMinor: 10,
                discountMinor: 0,
                tipMinor: 0,
              },
              {
                businessDate: '2026-08-11',
                orderCount: 2,
                taxMinor: 20,
                discountMinor: 5,
                tipMinor: 3,
              },
            ]
          : table === schema.payments
            ? [
                { businessDate: '2026-08-10', grossRevenueMinor: 100 },
                { businessDate: '2026-08-11', grossRevenueMinor: 200 },
              ]
            : []
      );
      const service = new AnalyticsService(db);

      const { filename, buffer } = await service.toXlsx('daily', {
        locationId: 'loc-1',
        tenantId: 't1',
      });

      expect(filename).toBe('sales-daily-loc-1.xlsx');
      expect(Buffer.isBuffer(buffer)).toBe(true);

      // Round-trip: re-parse with the same library (ExcelJS) to prove the
      // buffer is a real, readable workbook and not just bytes shaped like one.
      const ExcelJS = await import('exceljs');
      const workbook = new ExcelJS.Workbook();
      // exceljs's bundled Buffer type predates Node's current lib.dom-derived
      // Buffer<ArrayBufferLike> generic; the value is a real Buffer at runtime.
      await workbook.xlsx.load(buffer as any);
      const sheet = workbook.worksheets[0];

      expect(sheet.name).toBe('Report');
      // Header row + 2 data rows.
      expect(sheet.rowCount).toBe(3);

      const headerRow = sheet.getRow(1).values as any[];
      // ExcelJS row.values is 1-indexed (index 0 is unused/undefined).
      expect(headerRow.slice(1)).toEqual([
        'businessDate',
        'orderCount',
        'grossRevenueMinor',
        'taxMinor',
        'discountMinor',
        'tipMinor',
      ]);

      const dataRow1 = sheet.getRow(2);
      expect(dataRow1.getCell(1).value).toBe('2026-08-10');
      expect(dataRow1.getCell(2).value).toBe(1);
      expect(dataRow1.getCell(3).value).toBe(100);
      // Money/number columns must be numeric-typed, not strings, so Excel
      // can sum them directly.
      expect(typeof dataRow1.getCell(3).value).toBe('number');
      expect(typeof dataRow1.getCell(2).value).toBe('number');

      const dataRow2 = sheet.getRow(3);
      expect(dataRow2.getCell(1).value).toBe('2026-08-11');
      expect(dataRow2.getCell(3).value).toBe(200);
    });

    it('koristi iste (već izračunate) redove kao toCsv — isti izvor podataka, drugačija serijalizacija', async () => {
      const db = makeDb((table: any) =>
        table === schema.orderItems
          ? [{ productId: 'p1', productName: 'Pizza', quantitySold: 2, revenueMinor: 1000 }]
          : []
      );
      const service = new AnalyticsService(db);

      const { buffer } = await service.toXlsx('by-item', { locationId: 'loc-1', tenantId: 't1' });

      const ExcelJS = await import('exceljs');
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(buffer as any);
      const sheet = workbook.worksheets[0];

      expect(sheet.rowCount).toBe(2);
      const row = sheet.getRow(2);
      expect(row.getCell(1).value).toBe('p1');
      expect(row.getCell(2).value).toBe('Pizza');
      expect(row.getCell(3).value).toBe(2);
      expect(row.getCell(4).value).toBe(1000);
      expect(typeof row.getCell(4).value).toBe('number');
    });
  });
});

describe('AnalyticsService — cash/KDS analitika', () => {
  function makeExecDb(rows: any[], stationRows: any[] = []) {
    const db: any = makeDb(() => stationRows);
    db.execute = jest.fn().mockResolvedValue({ rows });
    return db;
  }

  describe('cashSessionVariance', () => {
    it('mapira redove, preimenovanu "poslednji close_count" atribuciju, i koristi runWithTimezoneErrorHandling', async () => {
      const db = makeExecDb([
        {
          session_id: 's1',
          status: 'closed',
          opened_by_employee_id: 'e-open',
          opened_by_first_name: 'Ana',
          opened_by_last_name: 'Anić',
          latest_close_count_employee_id: 'e-close',
          latest_close_count_first_name: 'Boban',
          latest_close_count_last_name: 'Bobić',
          opened_at: '2026-01-01T08:00:00Z',
          closed_at: '2026-01-01T20:00:00Z',
          opening_float_minor: 1000,
          closing_count_minor: 900,
          expected_cash_minor: 1000,
          variance_minor: -100,
          reconciliation_stale_at: null,
        },
      ]);
      const service = new AnalyticsService(db);

      const rows = await service.cashSessionVariance({
        locationId: 'loc-1',
        tenantId: 't1',
        from: '2026-01-01',
        to: '2026-01-31',
      });

      expect(rows).toEqual([
        {
          sessionId: 's1',
          status: 'closed',
          openedByEmployeeId: 'e-open',
          openedByEmployeeName: 'Ana Anić',
          latestCloseCountByEmployeeId: 'e-close',
          latestCloseCountByEmployeeName: 'Boban Bobić',
          openedAt: '2026-01-01T08:00:00Z',
          closedAt: '2026-01-01T20:00:00Z',
          openingFloatMinor: 1000,
          closingCountMinor: 900,
          expectedCashMinor: 1000,
          varianceMinor: -100,
          reconciliationStaleAt: null,
        },
      ]);
      expect(db.execute).toHaveBeenCalledTimes(1);
    });

    it('prevodi Postgres grešku nevažeće vremenske zone (22023) u InternalServerErrorException', async () => {
      const db: any = makeDb(() => []);
      const pgError: any = new Error('invalid input syntax for type ...');
      pgError.code = '22023';
      db.execute = jest.fn().mockRejectedValue(pgError);
      const service = new AnalyticsService(db);

      await expect(
        service.cashSessionVariance({
          locationId: 'loc-1',
          tenantId: 't1',
          from: '2026-01-01',
          to: '2026-01-31',
        })
      ).rejects.toThrow(/vremensku zonu/);
    });

    it('prosleđuje ostale greške bez izmene (nije timezone greška)', async () => {
      const db: any = makeDb(() => []);
      const otherError = new Error('connection refused');
      db.execute = jest.fn().mockRejectedValue(otherError);
      const service = new AnalyticsService(db);

      await expect(
        service.cashSessionVariance({
          locationId: 'loc-1',
          tenantId: 't1',
          from: '2026-01-01',
          to: '2026-01-31',
        })
      ).rejects.toThrow('connection refused');
    });

    it('uključuje employeeId filter u upit kada je prosleđen (query tekst sadrži i cs.employee_id i closer.employee_id)', async () => {
      const db = makeExecDb([]);
      const service = new AnalyticsService(db);

      await service.cashSessionVariance({
        locationId: 'loc-1',
        tenantId: 't1',
        from: '2026-01-01',
        to: '2026-01-31',
        employeeId: 'e-1',
      });

      const queryArg = (db.execute as jest.Mock).mock.calls[0][0];
      const serialized = JSON.stringify(queryArg);
      expect(serialized).toContain('cs.employee_id');
      expect(serialized).toContain('closer.employee_id');
    });
  });

  describe('cashVarianceTrend', () => {
    it('koerciju agregata u brojeve preko Number(...)', async () => {
      const db = makeExecDb([
        {
          date: '2026-01-01',
          session_count: '3',
          total_variance_minor: '-500',
          avg_variance_minor: '-166.67',
        },
      ]);
      const service = new AnalyticsService(db);

      const rows = await service.cashVarianceTrend({
        locationId: 'loc-1',
        tenantId: 't1',
        from: '2026-01-01',
        to: '2026-01-31',
      });

      expect(rows).toEqual([
        {
          date: '2026-01-01',
          sessionCount: 3,
          totalVarianceMinor: -500,
          avgVarianceMinor: -166.67,
        },
      ]);
    });
  });

  describe('kdsTicketPerformance', () => {
    it('mapira item-level metrike odvojeno od ticketCount, koerciju u brojeve', async () => {
      const db = makeExecDb([
        {
          station_id: 'st-1',
          station_name: 'Roštilj',
          ticket_count: '2',
          ticket_item_count: '5',
          avg_elapsed_seconds: '120.5',
          median_elapsed_seconds: '110',
          p90_elapsed_seconds: '180',
          p95_elapsed_seconds: '195',
        },
      ]);
      const service = new AnalyticsService(db);

      const rows = await service.kdsTicketPerformance({
        locationId: 'loc-1',
        tenantId: 't1',
        from: '2026-01-01',
        to: '2026-01-31',
      });

      expect(rows).toEqual([
        {
          stationId: 'st-1',
          stationName: 'Roštilj',
          ticketCount: 2,
          ticketItemCount: 5,
          avgElapsedSeconds: 120.5,
          medianElapsedSeconds: 110,
          p90ElapsedSeconds: 180,
          p95ElapsedSeconds: 195,
        },
      ]);
    });

    it('mapira p90/p95 u null kada ih baza vrati kao null (npr. samo jedna stavka u grupi)', async () => {
      const db = makeExecDb([
        {
          station_id: 'st-2',
          station_name: 'Salata',
          ticket_count: '1',
          ticket_item_count: '1',
          avg_elapsed_seconds: '60',
          median_elapsed_seconds: '60',
          p90_elapsed_seconds: null,
          p95_elapsed_seconds: null,
        },
      ]);
      const service = new AnalyticsService(db);

      const rows = await service.kdsTicketPerformance({
        locationId: 'loc-1',
        tenantId: 't1',
        from: '2026-01-01',
        to: '2026-01-31',
      });

      expect(rows[0].p90ElapsedSeconds).toBeNull();
      expect(rows[0].p95ElapsedSeconds).toBeNull();
    });

    it('SQL sadrži percentile_cont(0.9) i percentile_cont(0.95) pored postojećeg percentile_cont(0.5)', async () => {
      const db = makeExecDb([]);
      const service = new AnalyticsService(db);

      await service.kdsTicketPerformance({
        locationId: 'loc-1',
        tenantId: 't1',
        from: '2026-01-01',
        to: '2026-01-31',
      });

      const queryArg = (db.execute as jest.Mock).mock.calls[0][0];
      const serialized = JSON.stringify(queryArg);
      expect(serialized).toContain('percentile_cont(0.5)');
      expect(serialized).toContain('percentile_cont(0.9)');
      expect(serialized).toContain('percentile_cont(0.95)');
    });
  });

  describe('kdsSlaBreachRate', () => {
    it('vraća [] bez pozivanja execute() kada nema stanica u opsegu (prazna VALUES lista bi bila nevalidan SQL)', async () => {
      const db = makeExecDb([], []); // stationRows = [] -> nema stanica
      const service = new AnalyticsService(db);

      const rows = await service.kdsSlaBreachRate({
        locationId: 'loc-1',
        tenantId: 't1',
        from: '2026-01-01',
        to: '2026-01-31',
        stationId: 'st-empty',
      });

      expect(rows).toEqual([]);
      expect(db.execute).not.toHaveBeenCalled();
    });

    it('koristi deljenu SLA koerciju (getStationSlaThresholds) za VALUES listu i mapira breach redove', async () => {
      const stationRows = [{ id: 'st-1', settings: { slaCriticalSeconds: 500 } }];
      const executeRows = [
        {
          station_id: 'st-1',
          station_name: 'Roštilj',
          breach_count: '1',
          total_count: '4',
          breach_rate_percent: '25.0',
        },
      ];
      const db = makeExecDb(executeRows, stationRows);
      const service = new AnalyticsService(db);

      const rows = await service.kdsSlaBreachRate({
        locationId: 'loc-1',
        tenantId: 't1',
        from: '2026-01-01',
        to: '2026-01-31',
      });

      expect(rows).toEqual([
        {
          stationId: 'st-1',
          stationName: 'Roštilj',
          breachCount: 1,
          totalCount: 4,
          breachRatePercent: 25.0,
        },
      ]);
      const queryArg = (db.execute as jest.Mock).mock.calls[0][0];
      expect(JSON.stringify(queryArg)).toContain('double precision');
    });

    it('koristi DEFAULT_SLA_CRITICAL_SECONDS kada je slaCriticalSeconds nevažeći (0/negativan/NaN)', async () => {
      const stationRows = [{ id: 'st-1', settings: { slaCriticalSeconds: -5 } }];
      const db = makeExecDb([], stationRows);
      const service = new AnalyticsService(db);

      await service.kdsSlaBreachRate({
        locationId: 'loc-1',
        tenantId: 't1',
        from: '2026-01-01',
        to: '2026-01-31',
      });

      const queryArg = (db.execute as jest.Mock).mock.calls[0][0];
      // 900 = DEFAULT_SLA_CRITICAL_SECONDS (fallback jer -5 nije > 0)
      expect(JSON.stringify(queryArg)).toContain('900');
    });
  });

  describe('getFilterEmployees', () => {
    it('vraća SVE zaposlene (aktivne i neaktivne) sa isActive poljem', async () => {
      const db = makeDb(() => [
        { id: 'e1', firstName: 'Ana', lastName: 'Anić', isActive: true },
        { id: 'e2', firstName: 'Boban', lastName: 'Bobić', isActive: false },
      ]);
      const service = new AnalyticsService(db);

      const rows = await service.getFilterEmployees('t1');

      expect(rows).toEqual([
        { id: 'e1', name: 'Ana Anić', isActive: true },
        { id: 'e2', name: 'Boban Bobić', isActive: false },
      ]);
    });
  });

  describe('purchasePriceVariance', () => {
    it('računa varijansu kao ponderisan prosek stvarne cene minus standardni trošak', async () => {
      const db = makeExecDb([
        {
          inventory_product_id: 'ip1',
          inventory_product_name: 'Brašno',
          standard_cost_minor: '100',
          receipts_count: '2',
          quantity_received: '30',
          // (10 * 90 + 20 * 120) / 30 = 110
          actual_cost_minor: '110',
        },
      ]);
      const service = new AnalyticsService(db);

      const report = await service.purchasePriceVariance({
        locationId: 'loc-1',
        tenantId: 't1',
        from: '2026-01-01',
        to: '2026-01-31',
      });

      expect(report.rows).toEqual([
        {
          inventoryProductId: 'ip1',
          inventoryProductName: 'Brašno',
          receiptsCount: 2,
          quantityReceived: 30,
          standardCostMinor: 100,
          actualCostMinor: 110,
          varianceMinor: 10,
          totalVarianceMinor: 300,
        },
      ]);
      expect(db.execute).toHaveBeenCalledTimes(1);
    });

    it('prevodi Postgres grešku nevažeće vremenske zone (22023) u InternalServerErrorException', async () => {
      const db: any = makeDb(() => []);
      const pgError: any = new Error('invalid input syntax for type ...');
      pgError.code = '22023';
      db.execute = jest.fn().mockRejectedValue(pgError);
      const service = new AnalyticsService(db);

      await expect(
        service.purchasePriceVariance({
          locationId: 'loc-1',
          tenantId: 't1',
          from: '2026-01-01',
          to: '2026-01-31',
        })
      ).rejects.toThrow(/vremensku zonu/);
    });
  });
});

describe('AnalyticsService.cashSessionVariance — reconciliation staleness', () => {
  function dbReturning(rows: any[]) {
    return { execute: jest.fn().mockResolvedValue({ rows }) } as any;
  }

  const baseRow = {
    session_id: 's1',
    status: 'reconciled',
    opened_by_employee_id: 'e1',
    opened_by_first_name: 'Ana',
    opened_by_last_name: 'Anić',
    latest_close_count_employee_id: 'e1',
    latest_close_count_first_name: 'Ana',
    latest_close_count_last_name: 'Anić',
    opened_at: '2026-01-01T08:00:00Z',
    closed_at: '2026-01-01T20:00:00Z',
    opening_float_minor: 1000,
    closing_count_minor: 1000,
    expected_cash_minor: 1000,
    variance_minor: 0,
  };

  it('surfaces reconciliationStaleAt so a variance that no longer adds up is visible in the report', async () => {
    const service = new AnalyticsService(
      dbReturning([{ ...baseRow, reconciliation_stale_at: '2026-01-02T09:30:00Z' }])
    );

    const [row] = await service.cashSessionVariance({
      locationId: 'loc-1',
      tenantId: 't1',
      from: '2026-01-01',
      to: '2026-01-31',
    });

    // A session can be signed off as `reconciled` and still be stale: movements
    // that land after the close are accepted (refusing them would fail a real
    // payment), and reconcileCashSession does not recompute the variance.
    expect(row.status).toBe('reconciled');
    expect(row.reconciliationStaleAt).toBe('2026-01-02T09:30:00Z');
  });

  it('maps a healthy session to a null marker', async () => {
    const service = new AnalyticsService(
      dbReturning([{ ...baseRow, reconciliation_stale_at: null }])
    );

    const [row] = await service.cashSessionVariance({
      locationId: 'loc-1',
      tenantId: 't1',
      from: '2026-01-01',
      to: '2026-01-31',
    });

    expect(row.reconciliationStaleAt).toBeNull();
  });
});
