export interface OrderItemPricingInput {
  quantity?: number;
  unitPriceMinor: number;
  taxRateBps?: number;
  discountMinor?: number;
  modifiers?: Array<{ priceDeltaMinor: number; quantity?: number }>;
}

export interface OrderTotals {
  subtotalMinor: number;
  taxMinor: number;
  discountMinor: number;
  totalMinor: number;
}

/**
 * WHERE THIS FUNCTION'S GUARDS ACTUALLY LIVE.
 *
 * It does no validation of its own, and that is a deliberate division of
 * labour rather than an oversight — but the division is invisible from here,
 * so: `order.dto.ts` is what rejects the inputs this arithmetic cannot
 * meaningfully handle. `@Min(1)` on every quantity field, `@Min(0)` on
 * `priceDeltaMinor` and on `unitPriceMinor`.
 *
 * Two consequences worth knowing before changing either file:
 *
 *   - A negative `priceDeltaMinor` large enough to exceed the unit price would
 *     produce a negative subtotal, and `Math.min(discount, subtotal)` would
 *     then record a NEGATIVE discount on the line. The money stays right (the
 *     total clamps at zero) but the recorded discount is a fiction that would
 *     corrupt any discount report reading it.
 *   - `quantity` is defaulted with `??`, not `||`, so an explicit 0 means zero
 *     and not one. It used to be `||` here while the modifier quantity two
 *     lines down was already `??` — the same concept defaulted two different
 *     ways, disagreeing precisely at 0.
 *
 * Neither case is reachable through the API today. Both are reachable from any
 * caller that skips the DTO layer, which `database/seed.ts` already does.
 * order-pricing.spec.ts pins the DTO constraints as well as the arithmetic, so
 * relaxing one of those decorators fails a test rather than silently widening
 * what reaches this function.
 */
export function calculateOrderItemTotals(input: OrderItemPricingInput): OrderTotals {
  const quantity = input.quantity ?? 1;
  const modifierSubtotal = (input.modifiers ?? []).reduce(
    (sum, modifier) => sum + modifier.priceDeltaMinor * (modifier.quantity ?? 1),
    0
  );
  const subtotalMinor = (input.unitPriceMinor + modifierSubtotal) * quantity;
  const discountMinor = Math.min(input.discountMinor ?? 0, subtotalMinor);
  const taxableMinor = Math.max(0, subtotalMinor - discountMinor);
  const taxMinor = Math.round((taxableMinor * (input.taxRateBps ?? 0)) / 10_000);
  const totalMinor = taxableMinor + taxMinor;

  return { subtotalMinor, taxMinor, discountMinor, totalMinor };
}

export function sumTotals(items: OrderTotals[], tipMinor = 0): OrderTotals & { tipMinor: number } {
  const subtotalMinor = items.reduce((sum, item) => sum + item.subtotalMinor, 0);
  const taxMinor = items.reduce((sum, item) => sum + item.taxMinor, 0);
  const discountMinor = items.reduce((sum, item) => sum + item.discountMinor, 0);
  const totalMinor = items.reduce((sum, item) => sum + item.totalMinor, 0) + tipMinor;
  return { subtotalMinor, taxMinor, discountMinor, totalMinor, tipMinor };
}
