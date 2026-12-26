/** Pure helpers for "Detalj računa": merge GET /orders/:id lines with GET /orders/:id/item-balances. */

export interface OrderItemDto {
  id: string;
  productName: string;
  variantName?: string | null;
  quantity: number | string;
}
export interface OrderDetailDto {
  id: string;
  items?: OrderItemDto[] | null;
}
/** All money is integer minor units (para), as returned by cloud-api. */
export interface ItemBalanceDto {
  orderItemId: string;
  lineTotalMinor: number;
  allocatedMinor: number;
  remainingMinor: number;
}

export interface ReceiptLine {
  id: string;
  name: string;
  quantity: number | string;
  /** null = the server sent no usable balance for this line; the UI shows "—", never 0. */
  paidMinor: number | null;
  remainingMinor: number | null;
  /** True only when the server reported remainingMinor === 0. */
  paid: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isOrderId = (value: string): boolean => UUID.test(value.trim());

const known = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n);

export function mergeItemBalances(
  order: OrderDetailDto,
  balances: readonly ItemBalanceDto[]
): ReceiptLine[] {
  const byItem = new Map(balances.map((b) => [b.orderItemId, b]));
  return (order.items ?? []).map((item) => {
    const b = byItem.get(item.id);
    const usable = b !== undefined && known(b.allocatedMinor) && known(b.remainingMinor);
    return {
      id: item.id,
      name: item.variantName ? `${item.productName} (${item.variantName})` : item.productName,
      quantity: item.quantity,
      paidMinor: usable ? b.allocatedMinor : null,
      remainingMinor: usable ? b.remainingMinor : null,
      paid: usable && b.remainingMinor === 0,
    };
  });
}

export function receiptErrorMessage(status: number | undefined): string {
  if (status === 404) return 'Račun nije pronađen.';
  if (status === 403) return 'Nemate dozvolu za pregled računa.';
  return 'Nije moguće učitati račun. Proverite vezu i pokušajte ponovo.';
}

/** 403 and 404 do not get better by asking again. */
export const isRetryable = (status: number | undefined): boolean =>
  status !== 403 && status !== 404;
