jest.mock('drizzle-orm', () => {
  const actual = jest.requireActual('drizzle-orm');
  return {
    ...actual,
    eq: jest.fn(actual.eq),
    gte: jest.fn(actual.gte),
    lte: jest.fn(actual.lte),
    sql: jest.fn(actual.sql) as any,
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

      const rows = await service.dailySales({ locationId: 'loc-1' });

      expect(rows).toEqual([
        {
          businessDate: '2026-08-10',
          orderCount: 3,
          grossRevenueMinor: 5000,
          taxMinor: 300,
          discountMinor: 50,
          tipMinor: 100,
        },
        {
          businessDate: '2026-08-11',
          orderCount: 2,
          grossRevenueMinor: 0,
          taxMinor: 200,
          discountMinor: 0,
          tipMinor: 0,
        },
      ]);
    });

    it('primenjuje opseg datuma (from/to) preko gte/lte na orders.businessDate', async () => {
      const db = makeDb(() => []);
      const service = new AnalyticsService(db);

      await service.dailySales({ locationId: 'loc-1', from: '2026-08-01', to: '2026-08-31' });

      expect(gte).toHaveBeenCalledWith(schema.orders.businessDate, '2026-08-01');
      expect(lte).toHaveBeenCalledWith(schema.orders.businessDate, '2026-08-31');
    });

    it('ne poziva gte/lte kada from/to nisu prosleđeni', async () => {
      const db = makeDb(() => []);
      const service = new AnalyticsService(db);

      await service.dailySales({ locationId: 'loc-1' });

      expect(gte).not.toHaveBeenCalled();
      expect(lte).not.toHaveBeenCalled();
    });

    it('isključuje voided/cancelled narudžbe iz agregata narudžbi', async () => {
      const db = makeDb(() => []);
      const service = new AnalyticsService(db);

      await service.dailySales({ locationId: 'loc-1' });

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

      const rows = await service.salesByItem({ locationId: 'loc-1' });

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

      const rows = await service.salesByEmployee({ locationId: 'loc-1' });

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

      const { filename, csv } = await service.toCsv('daily', { locationId: 'loc-1' });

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

      const { csv } = await service.toCsv('by-item', { locationId: 'loc-1' });
      const lines = csv.trim().split('\r\n');
      expect(lines[1]).toBe('p1,"Pizza, ""Special""",2,1000');
    });
  });
});
