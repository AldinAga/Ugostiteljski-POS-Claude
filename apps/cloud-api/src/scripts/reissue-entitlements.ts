/**
 * One-off: re-sign the entitlement snapshot of every tenant whose current subscription is live.
 *
 * WHY: a snapshot is a signed copy of what the tenant's plan granted at issue time. When
 * `plans.features` changes underneath it (migration 0034 rewrote the four built-in plans to
 * explicit module lists), every existing snapshot keeps the OLD module set until something
 * re-issues it -- and a migration cannot, because signing needs the private key held by the
 * running app. Run this once after deploying such a change:
 *
 *   pnpm --filter cloud-api reissue:entitlements          (after `pnpm --filter cloud-api build`)
 *   docker exec ugpos-cloud-api node dist/scripts/reissue-entitlements.js   (Docker stack)
 *
 * It goes through CentralSubscriptionService.reissueSnapshotForTenant -- the same path demo
 * reset and every central subscription mutation use -- so revision allocation, core modules
 * and the signing key are exactly what the API itself would produce. Idempotent: running it
 * twice just issues one more revision with the same content. Exits 1 if any tenant failed,
 * after trying all of them (one bad tenant must not leave the rest stale).
 */
import { config as loadDotenv } from 'dotenv';
loadDotenv({ path: '.env.local' });
loadDotenv({ path: '.env' });

import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { inArray } from 'drizzle-orm';
import { AppModule } from '../app.module';
import { resolveRequiredSecrets } from '../bootstrap/resolve-secrets';
import * as schema from '../database/schema';
import { CentralSubscriptionService } from '../modules/central-admin/central-subscription.service';

/** Statuses whose tenants are still served; a canceled/suspended tenant keeps its last snapshot. */
const LIVE_STATUSES = ['active', 'trialing', 'past_due'] as const;

async function main(): Promise<number> {
  const logger = new Logger('ReissueEntitlements');
  await resolveRequiredSecrets(logger);
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const db = app.get<any>('DRIZZLE_DB', { strict: false });
    const central = app.get(CentralSubscriptionService, { strict: false });

    const rows: Array<{ tenantId: string }> = await db
      .selectDistinct({ tenantId: schema.subscriptions.tenantId })
      .from(schema.subscriptions)
      .where(inArray(schema.subscriptions.status, [...LIVE_STATUSES]));

    let failed = 0;
    for (const { tenantId } of rows) {
      try {
        // reissue reads the tenant's CURRENT (newest) subscription, so a tenant whose older
        // row is live but newest is canceled is skipped rather than resurrected.
        const current = await central.findCurrentForTenant(tenantId);
        if (!current || !(LIVE_STATUSES as readonly string[]).includes(current.status)) continue;
        const snapshot: any = await central.reissueSnapshotForTenant(tenantId);
        const payload = snapshot?.payload ?? {};
        const entitled = (payload.module_entitlements ?? [])
          .filter((m: { entitled: boolean }) => m.entitled)
          .map((m: { moduleId: string }) => m.moduleId);
        console.log(
          `reissued tenant=${tenantId} revision=${payload.revision} modules=${entitled.join(',')}`
        );
      } catch (err) {
        failed++;
        console.error(`FAILED tenant=${tenantId}: ${(err as Error).message}`);
      }
    }
    console.log(`done: ${rows.length - failed} ok, ${failed} failed`);
    return failed > 0 ? 1 : 0;
  } finally {
    await app.close();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
