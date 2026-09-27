import { sql } from 'drizzle-orm';
import type { DemoTx } from './demo-scenario.writer';
import {
  DEMO_RESET_DELETE_ORDER,
  DEMO_TEARDOWN_DELETE_ORDER,
  tenantScopeSql,
} from './demo-table-policy';

/** Deletes every reset-class row of one tenant. Must run inside the tx that holds the tenant row lock. */
export async function purgeDemoBusinessData(tx: DemoTx, tenantId: string): Promise<void> {
  for (const table of DEMO_RESET_DELETE_ORDER) {
    await tx.execute(
      sql`delete from ${sql.identifier(table)} where ${tenantScopeSql(table, tenantId)}`
    );
  }
}

/**
 * Removes a demo tenant completely. The explicit order matters: deleting the
 * tenants row alone would rely on ON DELETE CASCADE racing RESTRICT FKs
 * (orders/payments → locations, locations → legal_entities) inside one statement.
 */
export async function teardownDemoTenant(tx: DemoTx, tenantId: string): Promise<void> {
  await purgeDemoBusinessData(tx, tenantId);
  for (const table of DEMO_TEARDOWN_DELETE_ORDER) {
    await tx.execute(
      sql`delete from ${sql.identifier(table)} where ${tenantScopeSql(table, tenantId)}`
    );
  }
  await tx.execute(
    sql`delete from ${sql.identifier('tenants')} where ${tenantScopeSql('tenants', tenantId)}`
  );
}
