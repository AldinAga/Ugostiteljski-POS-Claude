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

export function calculateOrderItemTotals(input: OrderItemPricingInput): OrderTotals {
  const quantity = input.quantity || 1;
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
