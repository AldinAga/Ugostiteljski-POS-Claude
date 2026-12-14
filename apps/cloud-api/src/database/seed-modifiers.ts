import { and, eq } from 'drizzle-orm';
import * as schema from './schema';

/**
 * One option of a modifier group for the POS seed: the existing one (matched by group + name) or a
 * new row.
 *
 * The seed inserted every option with a fresh uuid and `onConflictDoNothing()`, but `modifiers` has
 * no unique key over (group_id, name), so nothing ever conflicted and each run added another full
 * set of options. Staging's demo menu showed every option four times. The groups were fine because
 * they are looked up by (tenant, code) first; this does the same for the options.
 *
 * An existing option is left untouched (price, default flag, order), exactly like the groups, so a
 * re-run never overrides what the owner edited.
 *
 * Its own module so a test can import it: importing seed.ts runs the seed.
 */
export async function ensureModifier(
  tx: any,
  ctx: {
    groupId: string;
    name: string;
    priceDeltaMinor: number;
    isDefault: boolean;
    displayOrder: number;
    at: Date;
  }
): Promise<{ id: string; created: boolean }> {
  const [existing] = await tx
    .select({ id: schema.modifiers.id })
    .from(schema.modifiers)
    .where(and(eq(schema.modifiers.groupId, ctx.groupId), eq(schema.modifiers.name, ctx.name)))
    .limit(1);
  if (existing) return { id: existing.id as string, created: false };

  const id = crypto.randomUUID();
  await tx.insert(schema.modifiers).values({
    id,
    groupId: ctx.groupId,
    name: ctx.name,
    priceDeltaMinor: ctx.priceDeltaMinor,
    isDefault: ctx.isDefault,
    displayOrder: ctx.displayOrder,
    isActive: true,
    createdAt: ctx.at,
    updatedAt: ctx.at,
  });
  return { id, created: true };
}
