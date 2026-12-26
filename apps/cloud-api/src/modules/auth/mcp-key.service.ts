import { createHash, randomBytes } from 'crypto';
import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { lockEmployeeRow } from './mcp-key-revocation';

export const MCP_KEY_PREFIX = 'mk_';
export type McpKeyScope = 'read' | 'write';

export interface McpKeyPrincipal {
  keyId: string;
  tenantId: string;
  employeeId: string;
  scope: McpKeyScope;
}

const DEFAULT_TTL_DAYS = 90;
const MAX_TTL_DAYS = 365;
const LAST_USED_REFRESH_MS = 60_000;

/** Same lookup digest at creation and at use; the key itself has 256 random bits, so no salt. */
export const hashMcpKey = (key: string) => createHash('sha256').update(key).digest('hex');

/**
 * Automation keys (MCP). The tenant and the acting employee come from the stored row, never from
 * the request; a key is exactly as powerful as its employee is at the moment of the call.
 */
@Injectable()
export class McpKeyService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  async create(
    tenantId: string,
    employeeId: string,
    input: { name: string; scope: McpKeyScope; expiresInDays?: number },
    session: { tokenIssuedAt?: number } = {}
  ) {
    const days = Math.min(
      Math.max(Math.floor(input.expiresInDays ?? DEFAULT_TTL_DAYS), 1),
      MAX_TTL_DAYS
    );
    const key = MCP_KEY_PREFIX + randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + days * 86_400_000);
    // One transaction under the employee-row lock: the check (still active, still owner) and the
    // insert see the same state, and a concurrent PIN change, deactivation or role change either
    // finishes first (and this refuses) or waits for this commit and then revokes the new key.
    const row = await this.db.transaction(async (tx: any) => {
      const employee = await lockEmployeeRow(tx, tenantId, employeeId);
      if (!employee?.isActive || !(await this.isOwner(tenantId, employeeId, tx))) {
        throw new ForbiddenException('Only the restaurant owner can create automation keys');
      }
      // JwtAuthGuard already refuses a token issued before the last PIN, role or active-flag
      // change (credentials_changed_at); this re-checks it under the row lock, so a change that
      // committed between the guard and here still wins. A token without an issue time is
      // refused too. Sign in again and retry.
      const changedAt = employee.credentialsChangedAt
        ? new Date(employee.credentialsChangedAt).getTime()
        : 0;
      // Stricter than the guard's whole-second rule: a key is a standing credential, so a session
      // from the same second as the change is refused too.
      if (typeof session.tokenIssuedAt !== 'number' || session.tokenIssuedAt * 1000 < changedAt) {
        throw new ForbiddenException(
          'Sign in again before creating an automation key: this session is older than the last change to your account'
        );
      }
      const [inserted] = await tx
        .insert(schema.mcpApiKeys)
        .values({
          tenantId,
          employeeId,
          name: input.name,
          keyPrefix: key.slice(MCP_KEY_PREFIX.length, MCP_KEY_PREFIX.length + 8),
          keyHash: hashMcpKey(key),
          scope: input.scope,
          expiresAt,
        })
        .returning();
      return inserted;
    });
    // The only moment the full key exists outside the caller's hands.
    return { id: row.id, key, keyPrefix: row.keyPrefix, scope: row.scope, expiresAt };
  }

  async list(tenantId: string, employeeId: string) {
    await this.assertOwner(tenantId, employeeId);
    return this.db
      .select({
        id: schema.mcpApiKeys.id,
        name: schema.mcpApiKeys.name,
        keyPrefix: schema.mcpApiKeys.keyPrefix,
        scope: schema.mcpApiKeys.scope,
        employeeId: schema.mcpApiKeys.employeeId,
        expiresAt: schema.mcpApiKeys.expiresAt,
        revokedAt: schema.mcpApiKeys.revokedAt,
        lastUsedAt: schema.mcpApiKeys.lastUsedAt,
        createdAt: schema.mcpApiKeys.createdAt,
      })
      .from(schema.mcpApiKeys)
      .where(eq(schema.mcpApiKeys.tenantId, tenantId))
      .orderBy(desc(schema.mcpApiKeys.createdAt));
  }

  async revoke(tenantId: string, employeeId: string, id: string) {
    await this.assertOwner(tenantId, employeeId);
    // The tenant is in the predicate, so another restaurant's key id is simply "not found".
    const rows = await this.db
      .update(schema.mcpApiKeys)
      .set({ revokedAt: sql`COALESCE(${schema.mcpApiKeys.revokedAt}, now())` })
      .where(and(eq(schema.mcpApiKeys.id, id), eq(schema.mcpApiKeys.tenantId, tenantId)))
      .returning({ id: schema.mcpApiKeys.id });
    if (rows.length === 0) throw new NotFoundException('Automation key not found');
  }

  /** null for anything that is not a live key of an active employee of the same tenant. */
  async authenticate(key: string): Promise<McpKeyPrincipal | null> {
    if (!key.startsWith(MCP_KEY_PREFIX)) return null;
    const rows = await this.db
      .select({
        keyId: schema.mcpApiKeys.id,
        tenantId: schema.mcpApiKeys.tenantId,
        employeeId: schema.mcpApiKeys.employeeId,
        scope: schema.mcpApiKeys.scope,
        lastUsedAt: schema.mcpApiKeys.lastUsedAt,
      })
      .from(schema.mcpApiKeys)
      .innerJoin(
        schema.employees,
        and(
          eq(schema.employees.id, schema.mcpApiKeys.employeeId),
          eq(schema.employees.tenantId, schema.mcpApiKeys.tenantId)
        )
      )
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.mcpApiKeys.tenantId))
      .where(
        and(
          eq(schema.mcpApiKeys.keyHash, hashMcpKey(key)),
          isNull(schema.mcpApiKeys.revokedAt),
          gt(schema.mcpApiKeys.expiresAt, new Date()),
          eq(schema.employees.isActive, true),
          // A suspended or deleted restaurant has no automation either.
          eq(schema.tenants.status, 'active')
        )
      )
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    // Only an owner may hold a key: demoting the creator switches the key off, not down.
    if (!(await this.isOwner(row.tenantId, row.employeeId))) return null;

    const stale = new Date(Date.now() - LAST_USED_REFRESH_MS);
    await this.db
      .update(schema.mcpApiKeys)
      .set({ lastUsedAt: new Date() })
      .where(
        and(
          eq(schema.mcpApiKeys.id, row.keyId),
          or(isNull(schema.mcpApiKeys.lastUsedAt), lt(schema.mcpApiKeys.lastUsedAt, stale))
        )
      )
      .catch(() => undefined); // a failed bookkeeping write must not fail the call
    return {
      keyId: row.keyId,
      tenantId: row.tenantId,
      employeeId: row.employeeId,
      scope: row.scope as McpKeyScope,
    };
  }

  private async assertOwner(tenantId: string, employeeId: string) {
    if (!(await this.isOwner(tenantId, employeeId))) {
      throw new ForbiddenException('Only the restaurant owner can manage automation keys');
    }
  }

  private async isOwner(
    tenantId: string,
    employeeId: string,
    exec: any = this.db
  ): Promise<boolean> {
    const rows = await exec
      .select({ name: schema.roles.name, isSystem: schema.roles.isSystem })
      .from(schema.employeeRoles)
      .innerJoin(schema.roles, eq(schema.employeeRoles.roleId, schema.roles.id))
      .where(
        and(eq(schema.roles.tenantId, tenantId), eq(schema.employeeRoles.employeeId, employeeId))
      );
    return rows.some((r: any) => r.isSystem && String(r.name).toLowerCase() === 'owner');
  }
}
