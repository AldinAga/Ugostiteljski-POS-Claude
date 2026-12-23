import { BadRequestException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as crypto from 'node:crypto';
import * as schema from '../../src/database/schema';
import { AnalyticsService } from '../../src/modules/analytics/analytics.service';
import { PaymentService } from '../../src/modules/payments/payment.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Dnevno zatvaranje / Z izvestaj, na pravom SQL-u: zbirovi po nacinu placanja
 * (AnalyticsService.paymentsByMethod / dailySales), presek smene
 * (PaymentService.getCashSessionSummary) i zatvaranje kase sa razlikom
 * (PaymentService.closeCashSession).
 *
 * Zasto Postgres tier a ne fake harness: svaka tvrdnja ovde je o predikatu
 * (status <> 'voided', opseg vremena, tip kretanja, lokacija) koji lazni DB
 * ne evaluira, pa bi test prosao i kad predikat nestane. Sav novac je ceo broj
 * minor jedinica.
 */
describe('Z izvestaj — zbirovi, storno i razlika u kasi (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let payments: PaymentService;
  let analytics: AnalyticsService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    payments = new PaymentService(db);
    analytics = new AnalyticsService(db);
    // PGlite applies every migration before the first query; that alone can pass Jest's 5 s default.
  }, 180_000);

  afterAll(async () => {
    await closePostgresTestDb();
  });

  /** Tenant + lokacija + (po zelji) otvorena smena sa pocetnim fiokom. */
  async function seed(opts: { openingFloatMinor?: number; openedAt?: Date } = {}) {
    const suffix = `zrep-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${suffix}`, slug: `tenant-${suffix}` })
      .returning();
    const [legalEntity] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [location] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: legalEntity.id,
        name: `Location ${suffix}`,
        code: `loc-${suffix}`,
      })
      .returning();
    const s = {
      tenantId: tenant.id as string,
      legalEntityId: legalEntity.id as string,
      locationId: location.id as string,
      nextOrderNumber: 1,
    };
    const session = await openSession(s, opts.openingFloatMinor ?? 0, opts.openedAt);
    return { ...s, cashSessionId: session.id as string };
  }

  type Base = { tenantId: string; locationId: string; nextOrderNumber: number };

  async function openSession(
    s: { tenantId: string; locationId: string },
    openingFloatMinor: number,
    openedAt?: Date
  ) {
    const [session] = await db
      .insert(schema.cashSessions)
      .values({
        tenantId: s.tenantId,
        locationId: s.locationId,
        openingFloatMinor,
        ...(openedAt ? { openedAt } : {}),
      })
      .returning();
    return session;
  }

  // Velik total: porudzbina ostaje otvorena, pa se placanja mogu slobodno
  // kombinovati i stornirati kroz isti put kao u produkciji.
  async function newOrder(s: Base, businessDate = '2026-09-30') {
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: s.tenantId,
        locationId: s.locationId,
        orderNumber: s.nextOrderNumber++,
        businessDate,
        totalMinor: 1_000_000,
      })
      .returning();
    return order.id as string;
  }

  async function pay(
    s: Base & { cashSessionId?: string },
    orderId: string,
    methodType: string,
    amountMinor: number
  ) {
    return payments.capturePayment({
      tenantId: s.tenantId,
      locationId: s.locationId,
      orderId,
      amountMinor,
      methodType,
      ...(methodType === 'cash' && s.cashSessionId ? { cashSessionId: s.cashSessionId } : {}),
    });
  }

  const day = (s: { tenantId: string; locationId: string }, from: string, to = from) => ({
    tenantId: s.tenantId,
    locationId: s.locationId,
    from,
    to,
  });

  async function readSession(id: string) {
    const [row] = await db.select().from(schema.cashSessions).where(eq(schema.cashSessions.id, id));
    return row;
  }

  async function movements(cashSessionId: string) {
    const rows = await db
      .select()
      .from(schema.cashMovements)
      .where(eq(schema.cashMovements.cashSessionId, cashSessionId));
    return rows.map((m: any) => [m.type, m.amountMinor] as [string, number]);
  }

  // ---------------------------------------------------------------------------
  // Zbirovi po nacinu placanja
  // ---------------------------------------------------------------------------
  describe('zbirovi po nacinu placanja', () => {
    it('razdvaja gotovinu, karticu i ostalo, sortira po iznosu, i zbir odgovara prometu dana', async () => {
      const s = await seed();
      const o1 = await newOrder(s);
      const o2 = await newOrder(s);
      await pay(s, o1, 'cash', 3000);
      await pay(s, o1, 'cash', 1500);
      await pay(s, o2, 'card', 2000);
      await pay(s, o2, 'voucher', 500);
      await pay(s, o2, 'other', 700);

      const rows = await analytics.paymentsByMethod(day(s, '2026-09-30'));

      expect(rows).toEqual([
        { methodType: 'cash', paymentCount: 2, amountMinor: 4500 },
        { methodType: 'card', paymentCount: 1, amountMinor: 2000 },
        { methodType: 'other', paymentCount: 1, amountMinor: 700 },
        { methodType: 'voucher', paymentCount: 1, amountMinor: 500 },
      ]);
      // "Ostalo" je sve sto nije gotovina ni kartica; zbir svih redova je promet dana.
      const total = rows.reduce((sum, r) => sum + r.amountMinor, 0);
      const [daily] = await analytics.dailySales(day(s, '2026-09-30'));
      expect(total).toBe(7700);
      expect(daily.grossRevenueMinor).toBe(total);
    });

    it('uzima samo poslovni dan iz zahtevanog opsega', async () => {
      const s = await seed();
      const today = await newOrder(s, '2026-09-30');
      const tomorrow = await newOrder(s, '2026-10-01');
      await pay(s, today, 'cash', 1000);
      await pay(s, tomorrow, 'cash', 20_000);
      await pay(s, tomorrow, 'card', 300_000);

      expect(await analytics.paymentsByMethod(day(s, '2026-09-30'))).toEqual([
        { methodType: 'cash', paymentCount: 1, amountMinor: 1000 },
      ]);
      expect(await analytics.paymentsByMethod(day(s, '2026-10-01'))).toEqual([
        { methodType: 'card', paymentCount: 1, amountMinor: 300_000 },
        { methodType: 'cash', paymentCount: 1, amountMinor: 20_000 },
      ]);
      const both = await analytics.paymentsByMethod(day(s, '2026-09-30', '2026-10-01'));
      expect(both.find((r) => r.methodType === 'cash')?.amountMinor).toBe(21_000);
    });

    it('storno uklanja uplatu iz zbira svog nacina placanja i iz prometa dana, a ostale ne dira', async () => {
      const s = await seed();
      const o = await newOrder(s);
      await pay(s, o, 'cash', 3000);
      const card = await pay(s, o, 'card', 2000);

      await payments.voidPayment(card.id, s.tenantId, { reason: 'Pogresna kartica' });

      const rows = await analytics.paymentsByMethod(day(s, '2026-09-30'));
      // Red kartice nestaje (nema reda sa nulom i nema broja stornirane uplate).
      expect(rows).toEqual([{ methodType: 'cash', paymentCount: 1, amountMinor: 3000 }]);
      const [daily] = await analytics.dailySales(day(s, '2026-09-30'));
      expect(daily.grossRevenueMinor).toBe(3000);
    });
  });

  // ---------------------------------------------------------------------------
  // Zatvaranje smene i razlika u kasi
  // ---------------------------------------------------------------------------
  describe('zatvaranje kase i razlika', () => {
    it('ocekivana gotovina = fioka + prodaja + uplata - isplata; tacno brojanje daje razliku 0', async () => {
      const s = await seed({ openingFloatMinor: 5000 });
      const o = await newOrder(s);
      await pay(s, o, 'cash', 4000);
      // Kartica nikad ne ulazi u fioku.
      await pay(s, o, 'card', 9000);
      await payments.createCashMovement({
        cashSessionId: s.cashSessionId,
        type: 'pay_in',
        amountMinor: 1000,
        tenantId: s.tenantId,
      });
      await payments.createCashMovement({
        cashSessionId: s.cashSessionId,
        type: 'pay_out',
        amountMinor: 700,
        tenantId: s.tenantId,
      });

      const closed = await payments.closeCashSession(
        s.cashSessionId,
        { closingCountMinor: 9300 },
        s.tenantId
      );

      // 5000 + 4000 + 1000 - 700
      expect(closed).toMatchObject({
        status: 'closed',
        expectedCashMinor: 9300,
        closingCountMinor: 9300,
        varianceMinor: 0,
      });
      expect(closed.closedAt).toBeTruthy();
      expect(await readSession(s.cashSessionId)).toMatchObject({
        expectedCashMinor: 9300,
        varianceMinor: 0,
      });
    });

    it('manjak i visak se upisuju sa znakom, u celim minor jedinicama', async () => {
      const shortage = await seed({ openingFloatMinor: 1000 });
      await pay(shortage, await newOrder(shortage), 'cash', 2501);
      const over = await seed({ openingFloatMinor: 1000 });
      await pay(over, await newOrder(over), 'cash', 2501);

      const a = await payments.closeCashSession(
        shortage.cashSessionId,
        { closingCountMinor: 3000 },
        shortage.tenantId
      );
      const b = await payments.closeCashSession(
        over.cashSessionId,
        { closingCountMinor: 3600 },
        over.tenantId
      );

      expect(a).toMatchObject({ expectedCashMinor: 3501, varianceMinor: -501 });
      expect(b).toMatchObject({ expectedCashMinor: 3501, varianceMinor: 99 });
    });

    it('storno gotovinske uplate pre zatvaranja smanjuje ocekivanu gotovinu (fioka sa samo pocetnim iznosom nema razliku)', async () => {
      const s = await seed({ openingFloatMinor: 2000 });
      const o = await newOrder(s);
      await pay(s, o, 'cash', 1500);
      const stornirana = await pay(s, o, 'cash', 4000);
      await payments.voidPayment(stornirana.id, s.tenantId, { reason: 'Pogresan iznos' });

      expect(await movements(s.cashSessionId)).toEqual(
        expect.arrayContaining([
          ['sale', 1500],
          ['sale', 4000],
          ['refund', 4000],
        ])
      );

      const closed = await payments.closeCashSession(
        s.cashSessionId,
        { closingCountMinor: 3500 },
        s.tenantId
      );

      // 2000 + 1500 (4000 je vracen). Bez storna bi ocekivano bilo 7500, a razlika -4000.
      expect(closed).toMatchObject({ expectedCashMinor: 3500, varianceMinor: 0 });
    });

    it('drugo zatvaranje iste kase se odbija i ne menja upisane iznose ni broj close_count kretanja', async () => {
      const s = await seed({ openingFloatMinor: 1000 });
      await pay(s, await newOrder(s), 'cash', 500);
      await payments.closeCashSession(s.cashSessionId, { closingCountMinor: 1400 }, s.tenantId);
      const before = await readSession(s.cashSessionId);

      await expect(
        payments.closeCashSession(s.cashSessionId, { closingCountMinor: 9999 }, s.tenantId)
      ).rejects.toBeInstanceOf(BadRequestException);

      const after = await readSession(s.cashSessionId);
      expect(after).toMatchObject({
        status: 'closed',
        closingCountMinor: 1400,
        expectedCashMinor: 1500,
        varianceMinor: -100,
      });
      expect(after.closedAt).toEqual(before.closedAt);
      const counts = (await movements(s.cashSessionId)).filter(([t]) => t === 'close_count');
      expect(counts).toEqual([['close_count', 1400]]);
    });

    it('zatvaranje jedne smene ne uzima kretanja prethodne smene iste lokacije', async () => {
      const s = await seed({ openingFloatMinor: 1000 });
      const o = await newOrder(s);
      await pay(s, o, 'cash', 8000);
      await payments.closeCashSession(s.cashSessionId, { closingCountMinor: 9000 }, s.tenantId);

      const next = await openSession(s, 500);
      await pay({ ...s, cashSessionId: next.id }, o, 'cash', 250);
      const closedNext = await payments.closeCashSession(
        next.id,
        { closingCountMinor: 750 },
        s.tenantId
      );

      expect(closedNext).toMatchObject({ expectedCashMinor: 750, varianceMinor: 0 });
    });

    it('kasno kretanje posle zatvaranja (sync storno) ne menja zamrznute iznose, obelezava smenu, a presek ostaje tacan', async () => {
      const s = await seed({ openingFloatMinor: 1000 });
      const o = await newOrder(s);
      const sale = await pay(s, o, 'cash', 6000);
      await payments.closeCashSession(s.cashSessionId, { closingCountMinor: 7000 }, s.tenantId);

      // Gateway dostavlja storno koji je konobar uradio offline, posle zatvaranja smene.
      await payments.voidPayment(sale.id, s.tenantId, {
        sync: { deviceId: crypto.randomUUID(), expectedOrderId: o },
      });

      const row = await readSession(s.cashSessionId);
      expect(row).toMatchObject({ expectedCashMinor: 7000, varianceMinor: 0 });
      expect(row.reconciliationStaleAt).toBeTruthy();
      const summary = await payments.getCashSessionSummary(s.cashSessionId, s.tenantId);
      expect(summary.expectedCashMinor).toBe(1000);
      expect(summary.cashSalesMinor).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Presek smene (gotovina / kartica)
  // ---------------------------------------------------------------------------
  describe('presek smene', () => {
    it('kartica se vezuje za smenu po lokaciji i vremenu: granice su ukljucene, stornirano, tudja lokacija i drugi nacini ne ulaze', async () => {
      const openedAt = new Date('2026-09-30T08:00:00.000Z');
      const closedAt = new Date('2026-09-30T16:00:00.000Z');
      const s = await seed({ openingFloatMinor: 0, openedAt });
      await db
        .update(schema.cashSessions)
        .set({ status: 'closed', closedAt })
        .where(eq(schema.cashSessions.id, s.cashSessionId));
      const [elsewhere] = await db
        .insert(schema.locations)
        .values({
          tenantId: s.tenantId,
          legalEntityId: s.legalEntityId,
          name: 'Druga lokacija',
          code: `loc2-${crypto.randomUUID()}`,
        })
        .returning();
      const o = await newOrder(s);
      const at = (iso: string) => new Date(iso);
      const insertPayment = (
        methodType: string,
        status: string,
        amountMinor: number,
        capturedAt: Date,
        locationId = s.locationId
      ) =>
        db.insert(schema.payments).values({
          tenantId: s.tenantId,
          locationId,
          orderId: o,
          methodType: methodType as any,
          status: status as any,
          amountMinor,
          capturedAt,
        });
      await insertPayment('card', 'captured', 1, at('2026-09-30T07:59:59.000Z')); // pre smene
      await insertPayment('card', 'captured', 10, openedAt); // tacno otvaranje
      await insertPayment('card', 'captured', 100, at('2026-09-30T12:00:00.000Z'));
      await insertPayment('card', 'captured', 1000, closedAt); // tacno zatvaranje
      await insertPayment('card', 'captured', 10_000, at('2026-09-30T16:00:01.000Z')); // posle smene
      await insertPayment('card', 'voided', 100_000, at('2026-09-30T12:00:00.000Z'));
      await insertPayment('voucher', 'captured', 1_000_000, at('2026-09-30T12:00:00.000Z'));
      await insertPayment(
        'card',
        'captured',
        10_000_000,
        at('2026-09-30T12:00:00.000Z'),
        elsewhere.id
      );

      const summary = await payments.getCashSessionSummary(s.cashSessionId, s.tenantId);

      expect(summary).toMatchObject({ cardSalesMinor: 1110, cardPaymentCount: 3 });
    });

    it('gotovinska prodaja u preseku isključuje stornirane uplate, a ocekivana gotovina ih vraca kroz refund', async () => {
      const s = await seed({ openingFloatMinor: 1000 });
      const o = await newOrder(s);
      await pay(s, o, 'cash', 2000);
      const stornirana = await pay(s, o, 'cash', 700);
      await payments.voidPayment(stornirana.id, s.tenantId, {});

      const summary = await payments.getCashSessionSummary(s.cashSessionId, s.tenantId);

      expect(summary).toMatchObject({
        expectedCashMinor: 3000,
        cashSalesMinor: 2000,
        cardSalesMinor: 0,
        cardPaymentCount: 0,
      });
    });
  });
});
