import { sql } from 'drizzle-orm';
import type { DemoTx } from './demo-scenario.writer';
import {
  DEMO_RESET_DELETE_ORDER,
  DEMO_TEARDOWN_DELETE_ORDER,
  tenantScopeSql,
} from './demo-table-policy';

export const NOT_A_DEMO_TENANT_MESSAGE = 'Samo demo restoran može da se resetuje ili obriše.';

/**
 * Defence in depth for the destructive paths: whatever the caller already
 * checked, nothing here deletes a row of a tenant that is not flagged is_demo.
 * The FOR UPDATE also serialises a concurrent reset/teardown of the same tenant.
 */
async function lockDemoTenantOrThrow(tx: DemoTx, tenantId: string): Promise<void> {
  const { rows } = (await tx.execute(
    sql`select id from tenants where id = ${tenantId} and is_demo = true for update`
  )) as unknown as { rows: unknown[] };
  if (rows.length !== 1) throw new Error(NOT_A_DEMO_TENANT_MESSAGE);
}

async function deleteResetRows(tx: DemoTx, tenantId: string): Promise<void> {
  for (const table of DEMO_RESET_DELETE_ORDER) {
    await tx.execute(
      sql`delete from ${sql.identifier(table)} where ${tenantScopeSql(table, tenantId)}`
    );
  }
}

/** Deletes every reset-class row of one demo tenant. Run inside a transaction. */
export async function purgeDemoBusinessData(tx: DemoTx, tenantId: string): Promise<void> {
  await lockDemoTenantOrThrow(tx, tenantId);
  await deleteResetRows(tx, tenantId);
}

/**
 * Removes a demo tenant completely. The explicit order matters: deleting the
 * tenants row alone would rely on ON DELETE CASCADE racing RESTRICT FKs
 * (orders/payments → locations, locations → legal_entities) inside one statement.
 * audit_logs is deliberately left (DEMO_TEARDOWN_RETAINED); its FK nulls tenant_id.
 */
export async function teardownDemoTenant(tx: DemoTx, tenantId: string): Promise<void> {
  await lockDemoTenantOrThrow(tx, tenantId);
  await deleteResetRows(tx, tenantId);
  for (const table of DEMO_TEARDOWN_DELETE_ORDER) {
    await tx.execute(
      sql`delete from ${sql.identifier(table)} where ${tenantScopeSql(table, tenantId)}`
    );
  }
  await tx.execute(
    sql`delete from ${sql.identifier('tenants')} where ${tenantScopeSql('tenants', tenantId)}`
  );
}
