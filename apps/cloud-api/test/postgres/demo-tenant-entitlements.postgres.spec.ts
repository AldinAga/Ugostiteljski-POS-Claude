import { desc, eq, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { DemoTenantService } from '../../src/modules/demo-tenant/demo-tenant.service';
import { CentralSubscriptionService } from '../../src/modules/central-admin/central-subscription.service';
import { CentralPlanService } from '../../src/modules/central-admin/central-plan.service';
import { SubscriptionService } from '../../src/modules/subscription/subscription.service';
import { EntitlementService } from '../../src/modules/subscription/entitlement.service';
import { EntitlementSignerService } from '../../src/modules/subscription/entitlement-signer.service';
import { Ed25519Service } from '../../src/modules/subscription/crypto/ed25519.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * The defect this pins: a tenant created through central (demo tenants included) got a
 * snapshot with every module `entitled:false`, because the plan row's `features` is the
 * legacy object map and issuance read it with `Array.includes`. Here the whole real chain
 * runs — DemoTenantService -> CentralSubscriptionService -> CentralPlanService ->
 * EntitlementService -> the entitlement_snapshots row — against a plan row carrying the
 * exact shape the seed writes, and the stored signed payload is what gets asserted.
 */
describe('Demo tenant entitlement snapshot from a legacy-shaped plan (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let planId: string;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    const [plan] = await db
      .insert(schema.plans)
      .values({
        code: `legacy-${Date.now()}`,
        name: 'Legacy Pro',
        // Highest price so DemoTenantService picks it over any plan other specs inserted.
        priceMonthlyCents: 2_000_000_000,
        features: { kds: true, fiscal: false, devices: 5, locations: 3 },
        isActive: true,
      })
      .returning();
    planId = plan.id;
  });

  afterAll(async () => {
    await db.update(schema.plans).set({ isActive: false }).where(eq(schema.plans.id, planId));
    await closePostgresTestDb();
  });

  it('entitles identity and the plan modules, and withholds the module the plan switches off', async () => {
    const ed = new Ed25519Service();
    const { privateKey } = ed.generateKeyPair();
    const config = {
      get: (k: string) =>
        ({ 'entitlement.privateKey': privateKey, 'entitlement.keyId': 'pg-test' })[k],
    };
    const entitlements = new EntitlementService(
      db as any,
      ed,
      new EntitlementSignerService(ed),
      config as any
    );
    const central = new CentralSubscriptionService(
      db as any,
      new SubscriptionService(db as any),
      new CentralPlanService(db as any),
      entitlements
    );
    const demo = new DemoTenantService(db as any, central);

    const creds = await demo.create({ name: 'Entitlement Demo' });

    const [snap] = await db
      .select()
      .from(schema.entitlementSnapshots)
      .where(eq(schema.entitlementSnapshots.tenantId, creds.tenantId))
      .orderBy(desc(schema.entitlementSnapshots.issuedAt))
      .limit(1);
    const payload = snap.payload as any;
    const entitled = (id: string) =>
      payload.module_entitlements.find((m: any) => m.moduleId === id)?.entitled;

    expect(entitled('identity')).toBe(true);
    expect(entitled('orders')).toBe(true);
    expect(entitled('production')).toBe(true);
    expect(entitled('fiscalization')).toBe(false);
    // ModuleGuard reads `features`, not module_entitlements.
    expect(payload.features).toContain('identity');

    // Reset must re-issue: plant a stale all-false snapshot (what pre-fix tenants carry)
    // as the latest, then reset and read the latest again.
    const stale = {
      ...payload,
      revision: payload.revision + 1,
      features: [],
      module_entitlements: payload.module_entitlements.map((m: any) => ({ ...m, entitled: false })),
    };
    await db.insert(schema.entitlementSnapshots).values({
      tenantId: creds.tenantId,
      subscriptionId: snap.subscriptionId,
      snapshotHash: 'stale',
      payload: stale,
      signature: 'stale',
      issuerKeyId: 'pg-test',
      issuedAt: new Date(Date.now() + 1000),
      expiresAt: snap.expiresAt,
    });

    await demo.reset(creds.tenantId);

    const [afterReset] = await db
      .select()
      .from(schema.entitlementSnapshots)
      .where(eq(schema.entitlementSnapshots.tenantId, creds.tenantId))
      .orderBy(desc(sql`(${schema.entitlementSnapshots.payload} ->> 'revision')::int`))
      .limit(1);
    const resetPayload = afterReset.payload as any;
    expect(resetPayload.revision).toBe(stale.revision + 1);
    expect(resetPayload.features).toEqual(
      expect.arrayContaining(['identity', 'orders', 'production'])
    );
    expect(resetPayload.features).not.toContain('fiscalization');
  });
});
