import { and, eq } from 'drizzle-orm';
import * as schema from './schema';

/**
 * The demo location's open cash shift for the POS seed: the existing one if there is one,
 * otherwise a new shift with its opening-float movement.
 *
 * The seed promises to be idempotent, but this section inserted a fresh open shift (and float)
 * on every run, and the deploy runs the seed on each deploy day. Staging's demo location built up
 * four open "Demo kas — jutarnja smena" rows that way. Since migration 0045 a location may hold
 * only one open shift, so a second insert would fail the whole seed with 23505 — reusing the open
 * one is both the idempotent behaviour and the only one that still runs.
 *
 * Its own module rather than a function inside seed.ts, so a test can import it: importing seed.ts
 * runs the seed and loads apps/cloud-api/.env, which could point the test at a real database.
 */
export async function ensureDemoCashSession(
  tx: any,
  ctx: {
    tenantId: string;
    locationId: string;
    employeeId: string;
    openingFloatMinor: number;
    at: Date;
  }
): Promise<{ id: string; created: boolean }> {
  const [existing] = await tx
    .select({ id: schema.cashSessions.id })
    .from(schema.cashSessions)
    .where(
      and(
        eq(schema.cashSessions.tenantId, ctx.tenantId),
        eq(schema.cashSessions.locationId, ctx.locationId),
        eq(schema.cashSessions.status, 'open')
      )
    )
    .limit(1);
  if (existing) return { id: existing.id as string, created: false };

  const id = crypto.randomUUID();
  await tx.insert(schema.cashSessions).values({
    id,
    tenantId: ctx.tenantId,
    locationId: ctx.locationId,
    employeeId: ctx.employeeId,
    status: 'open',
    openingFloatMinor: ctx.openingFloatMinor,
    currency: 'RSD',
    openedAt: ctx.at,
    note: 'Demo kas — jutarnja smena',
    createdAt: ctx.at,
    updatedAt: ctx.at,
  });
  await tx.insert(schema.cashMovements).values({
    id: crypto.randomUUID(),
    cashSessionId: id,
    type: 'open_float',
    amountMinor: ctx.openingFloatMinor,
    employeeId: ctx.employeeId,
    createdAt: ctx.at,
  });
  return { id, created: true };
}
