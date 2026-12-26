import { and, eq, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';

/**
 * Locks the employee row for the rest of the transaction and returns it (undefined if it is not
 * an employee of this restaurant). Key creation and every credential or standing change take this
 * lock first, so they run one after the other: a key can never be committed between a change's
 * revocation sweep and its commit, which is what a stolen session racing a reset needs.
 */
export async function lockEmployeeRow(
  exec: any,
  tenantId: string,
  employeeId: string
): Promise<{ id: string; isActive: boolean; credentialsChangedAt: Date | null } | undefined> {
  const rows = await exec
    .select({
      id: schema.employees.id,
      isActive: schema.employees.isActive,
      credentialsChangedAt: schema.employees.credentialsChangedAt,
    })
    .from(schema.employees)
    .where(and(eq(schema.employees.id, employeeId), eq(schema.employees.tenantId, tenantId)))
    .for('update');
  return rows[0];
}

/**
 * Revokes every automation key an employee holds. Takes the caller's executor so it runs in the
 * same transaction as the change that triggered it (a PIN change, a deactivation, a role change):
 * a key must not outlive the credential or standing it was issued under. COALESCE keeps the
 * original revocation time of a key that was already revoked.
 */
export async function revokeEmployeeKeys(
  exec: any,
  tenantId: string,
  employeeId: string
): Promise<void> {
  await exec
    .update(schema.mcpApiKeys)
    .set({ revokedAt: sql`COALESCE(${schema.mcpApiKeys.revokedAt}, now())` })
    .where(
      and(eq(schema.mcpApiKeys.tenantId, tenantId), eq(schema.mcpApiKeys.employeeId, employeeId))
    );
}

/**
 * Stamps `credentials_changed_at`, which makes JwtAuthGuard refuse every access token issued
 * before now (and McpKeyService.create refuse a session older than it). Run in the same
 * transaction as the PIN, role or active-flag change it records.
 */
export async function markCredentialsChanged(
  exec: any,
  tenantId: string,
  employeeId: string
): Promise<void> {
  await exec
    .update(schema.employees)
    .set({ credentialsChangedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(schema.employees.id, employeeId), eq(schema.employees.tenantId, tenantId)));
}
