import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { firstPendingStep } from '@platform/onboarding/steps';
import { runStepConformance } from '@platform/onboarding/steps/conformance';
import { PasswordHasherService } from '../../src/common/security/password-hasher.service';
import { EmployeeService } from '../../src/modules/auth/employee.service';
import { posFirstRunPlan, type PosStepCtx } from '../../src/modules/onboarding/first-run.plan';
import { FirstRunStepsService } from '../../src/modules/onboarding/first-run-steps.service';
import { OnboardingService } from '../../src/modules/onboarding/onboarding.service';
import * as schema from '../../src/database/schema';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * POS's first-run steps described in @platform/onboarding's step contract (SPEC section 9), run
 * against real SQL: every step's idempotency is a claim on onboarding_steps plus ON CONFLICT
 * inserts, which only a database evaluates. No concurrency here, so the PGlite tier is enough.
 */
let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
let onboarding: OnboardingService;
let steps: FirstRunStepsService;

beforeAll(async () => {
  db = await getPostgresTestDb();
  onboarding = new OnboardingService(db as any);
  const employees = new EmployeeService(
    db as any,
    new PasswordHasherService(),
    'first-run-plan-spec-key-0123456789abcd'
  );
  steps = new FirstRunStepsService(db as any, onboarding, employees);
});

afterAll(async () => {
  await closePostgresTestDb();
});

async function rows<T = Record<string, unknown>>(query: ReturnType<typeof sql>): Promise<T[]> {
  const res: any = await db.execute(query);
  return res.rows as T[];
}

/** A tenant the wizard has not touched: a default legal entity and the signed-in owner. */
async function freshCtx(): Promise<PosStepCtx> {
  const tenantId = randomUUID();
  await db.execute(
    sql`insert into tenants (id, name, slug) values (${tenantId}, 'Plan', ${'frp-' + tenantId})`
  );
  await db.execute(
    sql`insert into legal_entities (tenant_id, name, address, is_default)
        values (${tenantId}, 'Firma', '{}'::jsonb, true)`
  );
  const [owner] = await db
    .insert(schema.employees)
    .values({
      id: randomUUID(),
      tenantId,
      firstName: 'Vlasnik',
      lastName: 'Test',
      employeeCode: 'O1',
      isActive: true,
    })
    .returning();
  return { tenantId, employeeId: owner.id, steps, onboarding };
}

/**
 * Everything a step can change, per tenant, as plain values. completed_at is part of it: a repeat
 * that re-claimed a step would move it.
 */
async function observe(ctx: PosStepCtx) {
  const t = ctx.tenantId;
  const count = async (table: string) =>
    Number(
      (
        await rows<{ n: number }>(
          sql`select count(*)::int as n from ${sql.identifier(table)} where tenant_id = ${t}`
        )
      )[0].n
    );
  return {
    steps: await rows(
      sql`select step_key, status, result_ref, completed_at::text as completed_at
          from onboarding_steps where tenant_id = ${t} order by step_key`
    ),
    locations: await rows(
      sql`select id, name, code from locations where tenant_id = ${t} order by code`
    ),
    stations: await rows(
      sql`select id, code, name from kitchen_stations where tenant_id = ${t} order by code`
    ),
    areas: await rows(
      sql`select a.id, a.code, a.name from areas a join locations l on l.id = a.location_id
          where l.tenant_id = ${t} order by a.code`
    ),
    tables: await rows(
      sql`select tb.area_id, tb.number from tables tb join areas a on a.id = tb.area_id
          join locations l on l.id = a.location_id where l.tenant_id = ${t}
          order by tb.number`
    ),
    products: await count('products'),
    categories: await count('categories'),
    taxProfiles: await count('tax_profiles'),
    paymentMethods: await count('payment_methods'),
    pin: await rows(
      sql`select pin_lookup from employees where tenant_id = ${t} order by employee_code`
    ),
  };
}

const byKey = (key: string) => posFirstRunPlan.filter((s) => s.key === key);

// "Lokal" on a tenant the wizard has never seen.
runStepConformance(
  posFirstRunPlan.filter((s) => s.key === 'location'),
  {
    makeCtx: freshCtx,
    inputs: { location: { name: 'Kafana Centar', address: 'Glavna 1' } },
    observe,
  }
);

// The steps that hang off the location get a tenant whose location step is already done; none
// of THESE steps is done on it, which is what the contract requires of a fresh context.
runStepConformance([...byKey('stations'), ...byKey('menu'), ...byKey('tables')], {
  makeCtx: async () => {
    const ctx = await freshCtx();
    await steps.createLocation(ctx.tenantId, { name: 'Kafana Centar' });
    return ctx;
  },
  inputs: {
    stations: {
      stations: [
        { code: 'Kitchen', name: 'Kuhinja' },
        { code: 'Beverages', name: 'Šank' },
      ],
    },
    menu: { mode: 'sample' },
    tables: { count: 6 },
  },
  observe,
});

describe('POS first-run plan, outside the idempotency suite', () => {
  it('lists the six steps in ONBOARDING_STEP_KEYS order, and only Lokal is required', () => {
    expect(posFirstRunPlan.map((s) => [s.key, s.skippable])).toEqual([
      ['location', false],
      ['stations', true],
      ['owner_pin', true],
      ['menu', true],
      ['tables', true],
      ['connect', true],
    ]);
  });

  it('the first pending step follows onboarding_steps, skips included', async () => {
    const ctx = await freshCtx();
    expect(await firstPendingStep(posFirstRunPlan, ctx)).toBe('location');
    await steps.createLocation(ctx.tenantId, { name: 'Lokal' });
    await onboarding.skip(ctx.tenantId, 'stations');
    expect(await firstPendingStep(posFirstRunPlan, ctx)).toBe('owner_pin');
  });

  // FINDING, not a contract pass: owner_pin is deliberately not idempotent. A second run answers
  // 409 ("PIN za kasu je već postavljen...") so a finished wizard step can never replace a PIN
  // behind the staff screen's permission and audit trail. The plan keeps that behaviour and
  // reports it as a refusal instead of claiming idempotency, so the step is not in the suite above.
  it('owner_pin refuses its repeat instead of replacing the PIN', async () => {
    const ctx = await freshCtx();
    const [pinStep] = byKey('owner_pin');
    expect(await pinStep.isDone(ctx)).toBe(false);
    expect(await pinStep.run(ctx, { pin: '4821' })).toEqual({ status: 'done', resultRef: null });
    const after = await observe(ctx);
    expect(await pinStep.isDone(ctx)).toBe(true);
    const again = await pinStep.run(ctx, { pin: '4821' });
    expect(again).toEqual({
      status: 'refused',
      message: 'PIN za kasu je već postavljen. Promenite ga u podešavanjima osoblja.',
    });
    expect(await observe(ctx)).toEqual(after);
  });

  // Not in the suite either: nothing the wizard does completes "Povezivanje". A gateway heartbeat
  // claims it on evidence (DeviceService), so on a fresh tenant run refuses and claims nothing.
  it('connect is never reported done without the claim a gateway heartbeat makes', async () => {
    const ctx = await freshCtx();
    const [connect] = byKey('connect');
    const before = await observe(ctx);
    const r = await connect.run(ctx, undefined);
    expect(r.status).toBe('refused');
    expect(await connect.isDone(ctx)).toBe(false);
    expect(await observe(ctx)).toEqual(before);

    await db.transaction((tx) => onboarding.claimStep(tx, ctx.tenantId, 'connect', 'done', null));
    expect(await connect.run(ctx, undefined)).toEqual({ status: 'done', resultRef: null });
  });

  it('a refused input is returned, not thrown, and leaves the step pending', async () => {
    const ctx = await freshCtx();
    const [location] = byKey('location');
    expect(await location.run(ctx, { name: '   ' })).toEqual({
      status: 'refused',
      message: 'Unesite naziv lokala.',
    });
    expect(await location.isDone(ctx)).toBe(false);
  });
});
