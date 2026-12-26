// Off by default (the opposite of the COGS flag): the receipt-detail panel exists only when
// NEXT_PUBLIC_ITEM_BALANCES_ENABLED is exactly "true".
export const ITEM_BALANCES_ENABLED = process.env.NEXT_PUBLIC_ITEM_BALANCES_ENABLED === 'true';
