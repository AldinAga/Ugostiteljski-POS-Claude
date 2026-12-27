/**
 * Same arithmetic as cloud-api modules/orders/item-balances.ts (effectiveLineTotals), so the gateway
 * and the cloud agree on what each line may still take. Keep the two in step.
 */
/**
 * What every line is worth, given that the bill as a whole is worth `targetMinor` and some lines
 * already took `allocatedMinor` (captured payments). Pure.
 *
 * The target is spread over the lines in proportion to their own totals (largest remainder, ties
 * by id), so an order-level discount, or a surcharge, is shared by the lines instead of being left
 * for whoever pays last. A line that was already charged MORE than its proportional share (it was
 * paid in full before the discount landed) is settled at what it was charged and takes no part in
 * the spread; the others then carry the whole difference. That is what keeps "comp the rest"
 * working after one line is paid, and it is stable: paying a line exactly what it still owes
 * changes nobody's share. The result adds up to `targetMinor` unless the settled lines alone
 * already exceed it. BigInt: target * line overflows a double well within integer-minor range.
 */
export function effectiveLineTotals(
  lines: Array<{ id: string; lineTotalMinor: number; allocatedMinor: number }>,
  targetMinor: number
): Map<string, number> {
  const out = new Map<string, number>();
  const target = Math.max(0, targetMinor);
  let free = lines.filter((l) => l.lineTotalMinor > 0);
  const settled = lines.filter((l) => l.lineTotalMinor <= 0);
  for (;;) {
    const settledSum = settled.reduce((s, l) => s + l.allocatedMinor, 0);
    const x = BigInt(Math.max(0, target - settledSum));
    const weight = BigInt(free.reduce((s, l) => s + l.lineTotalMinor, 0));
    if (!free.length || weight === 0n) break;
    // charged > proportional share, compared without rounding: p * W > X * L
    const over = free.filter(
      (l) => BigInt(l.allocatedMinor) * weight > x * BigInt(l.lineTotalMinor)
    );
    if (!over.length) break;
    settled.push(...over);
    free = free.filter((l) => !over.includes(l));
  }
  for (const l of settled) out.set(l.id, l.allocatedMinor);

  const x = BigInt(Math.max(0, target - settled.reduce((s, l) => s + l.allocatedMinor, 0)));
  const weight = BigInt(free.reduce((s, l) => s + l.lineTotalMinor, 0));
  const parts = free.map((l) => {
    const num = x * BigInt(l.lineTotalMinor);
    return weight === 0n
      ? { id: l.id, floor: 0n, rem: 0n }
      : { id: l.id, floor: num / weight, rem: num % weight };
  });
  let left = weight === 0n ? 0n : x - parts.reduce((s, p) => s + p.floor, 0n);
  const order = [...parts].sort((a, b) =>
    a.rem === b.rem ? (a.id < b.id ? -1 : 1) : a.rem > b.rem ? -1 : 1
  );
  for (const p of order) {
    out.set(p.id, Number(p.floor) + (left > 0n ? 1 : 0));
    if (left > 0n) left -= 1n;
  }
  return out;
}
