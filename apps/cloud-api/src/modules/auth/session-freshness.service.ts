import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import * as schema from '../../database/schema';

/** How long a lookup is reused. A change made through this process is seen at once (forget()). */
const DEFAULT_TTL_MS = 5_000;
const MAX_ENTRIES = 10_000;

/**
 * Answers "was this access token issued before the employee's PIN, role or active flag last
 * changed?" for JwtAuthGuard. One indexed primary-key read per employee per few seconds, not per
 * request; a change made by this process drops the cached answer immediately, a change made by
 * another instance is seen after at most `ttlMs`.
 */
@Injectable()
export class SessionFreshnessService {
  private readonly cache = new Map<string, { at: number; changedAtMs: number | null }>();
  /** Bumped by forget(); lets a read in flight notice that a write overtook it. */
  private readonly generation = new Map<string, number>();

  /** Not a constructor argument (Nest would try to inject a number); tests set it to 0. */
  ttlMs = DEFAULT_TTL_MS;

  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  /** True when the token predates the employee's last credential change (or carries no issue time). */
  async isStale(tenantId: string, employeeId: string, iatSeconds?: number): Promise<boolean> {
    const changedAtMs = await this.changedAtMs(tenantId, employeeId);
    if (changedAtMs === null) return false;
    if (typeof iatSeconds !== 'number') return true;
    // iat has whole-second resolution: a token minted in the same second as the change counts as
    // fresh, otherwise the sign-in right after a PIN reset would be refused.
    return iatSeconds < Math.floor(changedAtMs / 1000);
  }

  /** Called after a local write so this process never serves the answer from before it. */
  forget(tenantId: string, employeeId: string): void {
    const key = `${tenantId}:${employeeId}`;
    this.cache.delete(key);
    // A read that started before this write must not put its (older) answer back afterwards.
    this.generation.set(key, (this.generation.get(key) ?? 0) + 1);
  }

  private async changedAtMs(tenantId: string, employeeId: string): Promise<number | null> {
    const key = `${tenantId}:${employeeId}`;
    const hit = this.cache.get(key);
    const now = Date.now();
    if (hit && now - hit.at < this.ttlMs) return hit.changedAtMs;

    const generationBefore = this.generation.get(key) ?? 0;
    const rows = await this.db
      .select({ changedAt: schema.employees.credentialsChangedAt })
      .from(schema.employees)
      .where(and(eq(schema.employees.id, employeeId), eq(schema.employees.tenantId, tenantId)))
      .limit(1);
    const changedAtMs = rows[0]?.changedAt ? new Date(rows[0].changedAt).getTime() : null;
    if ((this.generation.get(key) ?? 0) !== generationBefore) return changedAtMs; // do not cache
    if (this.cache.size >= MAX_ENTRIES) {
      this.cache.clear();
      this.generation.clear();
    }
    this.cache.set(key, { at: now, changedAtMs });
    return changedAtMs;
  }
}
