/**
 * Pure arithmetic and decisions for the COGS snapshot (docs/superpowers/specs/
 * cogs-average-cost-design.md, 3.1, 3.3, 3.4, 3.5). Everything is integer/BigInt: quantities are
 * carried as "scaled" bigints (value * 1e6, the numeric(20,6) scale) and prices in micro-minor
 * units, so no float ever touches money.
 */

export const SCALE = 1_000_000n;

export type CostBasis =
  'average' | 'average_negative_stock' | 'standard_fallback' | 'none' | 'unit_mismatch';

export type CostStatus =
  'costed' | 'estimated' | 'no_recipe' | 'ingredient_without_cost' | 'no_warehouse';

/** numeric(20,6) string or number -> value * 1e6 as bigint (round half up, non-negative inputs). */
export function toScaled(value: string | number | null | undefined): bigint {
  const s = String(value ?? '0').trim();
  const m = /^(-?)(\d+)(?:\.(\d*))?$/.exec(s);
  if (!m) return BigInt(Math.round(Number(s) * 1e6) || 0);
  const frac = (m[3] ?? '').padEnd(7, '0');
  const whole = BigInt(m[2]! + frac.slice(0, 6));
  const rounded = frac[6]! >= '5' ? whole + 1n : whole;
  return m[1] ? -rounded : rounded;
}

/** Inverse of toScaled: a numeric(20,6) string. */
export function fromScaled(value: bigint): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const s = (abs / SCALE).toString() + '.' + (abs % SCALE).toString().padStart(6, '0');
  return neg ? `-${s}` : s;
}

/** Half-up division for non-negative operands. */
export function divRound(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator / 2n) / denominator;
}

export interface UnitRow {
  id: string;
  baseUnitId: string | null;
  conversionFactorToBase: string | null;
}

export type UnitConversion =
  | { ok: true; mode: 'identity' }
  | { ok: true; mode: 'mul' | 'div'; factorScaled: bigint }
  | { ok: false };

/**
 * How to turn a recipe quantity into the ingredient's base unit.
 *
 * Direction of `conversion_factor_to_base`: the demo seed stores gram with factor 0.001 and base
 * kilogram, and the admin UI test does the same, so the factor is "base units in ONE of this
 * unit" and quantity_in_base = quantity * factor. (The schema comment says the opposite; the
 * data wins. Confirm on a real tenant before relying on a unit that is not a metric pair.)
 * Anything we cannot place on that relation is a mismatch: never a silent 1:1.
 */
export function resolveUnitConversion(
  recipeUnitId: string | null,
  inventoryUnitId: string | null,
  units: Map<string, UnitRow>
): UnitConversion {
  if (!recipeUnitId || recipeUnitId === inventoryUnitId) return { ok: true, mode: 'identity' };
  if (!inventoryUnitId) return { ok: false };
  const recipe = units.get(recipeUnitId);
  const inventory = units.get(inventoryUnitId);
  if (!recipe || !inventory) return { ok: false };
  const factorOf = (u: UnitRow) =>
    u.conversionFactorToBase ? toScaled(u.conversionFactorToBase) : 0n;
  if (recipe.baseUnitId === inventory.id && factorOf(recipe) > 0n) {
    return { ok: true, mode: 'mul', factorScaled: factorOf(recipe) };
  }
  if (inventory.baseUnitId === recipe.id && factorOf(inventory) > 0n) {
    return { ok: true, mode: 'div', factorScaled: factorOf(inventory) };
  }
  return { ok: false };
}

/** quantity_per_unit * conversion * items sold, scaled by 1e6 (one rounding, at the end). */
export function consumedScaled(
  perUnitScaled: bigint,
  conversion: Extract<UnitConversion, { ok: true }>,
  itemQuantity: number
): bigint {
  const q = BigInt(itemQuantity);
  if (conversion.mode === 'identity') return perUnitScaled * q;
  if (conversion.mode === 'mul')
    return divRound(perUnitScaled * conversion.factorScaled * q, SCALE);
  return divRound(perUnitScaled * SCALE * q, conversion.factorScaled);
}

/** cost_micro = ROUND(quantity * unit_cost_micro); quantity is scaled by 1e6. */
export function lineCostMicro(consumed: bigint, unitCostMicro: bigint): bigint {
  return divRound(consumed * unitCostMicro, SCALE);
}

/**
 * Which price a sale line is valued at (3.4). `inserted` = the stock level did not exist and was
 * created by this very sale, so the price it carries is the standard cost we passed in.
 */
export function pickUnitCost(args: {
  inserted: boolean;
  averageMicro: bigint;
  stockAfter: number;
  defaultCostMinor: number;
}): { basis: CostBasis; unitCostMicro: bigint | null } {
  const standard = BigInt(Math.max(args.defaultCostMinor, 0)) * SCALE;
  const fallback = (): { basis: CostBasis; unitCostMicro: bigint | null } =>
    standard > 0n
      ? { basis: 'standard_fallback', unitCostMicro: standard }
      : { basis: 'none', unitCostMicro: null };
  if (args.inserted || args.averageMicro <= 0n) return fallback();
  return {
    basis: args.stockAfter < 0 ? 'average_negative_stock' : 'average',
    unitCostMicro: args.averageMicro,
  };
}

/** Header status and cogs_minor from the lines. Unknown stays NULL, never 0 (3.3). */
export function summarize(lines: Array<{ basis: CostBasis; costMicro: bigint | null }>): {
  status: CostStatus;
  cogsMinor: bigint | null;
} {
  if (lines.length === 0) return { status: 'no_recipe', cogsMinor: null };
  if (
    lines.some((l) => l.basis === 'none' || l.basis === 'unit_mismatch' || l.costMicro === null)
  ) {
    return { status: 'ingredient_without_cost', cogsMinor: null };
  }
  const total = lines.reduce((sum, l) => sum + (l.costMicro ?? 0n), 0n);
  const estimated = lines.some((l) => l.basis !== 'average');
  return { status: estimated ? 'estimated' : 'costed', cogsMinor: divRound(total, SCALE) };
}
