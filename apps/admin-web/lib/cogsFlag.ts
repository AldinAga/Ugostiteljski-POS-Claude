// On by default; only an explicit NEXT_PUBLIC_COGS_ENABLED=false turns the margin tab and the refund-outcome field off.
export const COGS_ENABLED = process.env.NEXT_PUBLIC_COGS_ENABLED !== 'false';
