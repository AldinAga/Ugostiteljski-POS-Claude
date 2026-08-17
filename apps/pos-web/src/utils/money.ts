// NOTE: intentionally not using @pos/money here — its published dist/index.js
// (CommonJS, built via `tsc`) does not survive Rollup's production bundling
// in this app (`vite build` fails with "X is not exported by
// .../packages/money/dist/index.js" for every named export, including ones
// that plainly exist in the file). That's a packaging gap in the shared
// @pos/money package (missing ESM build / broken CJS named-export
// interop under Rollup), not something specific to pos-web — flagged
// separately rather than fixed here since it's a shared package other
// apps may also depend on. This is a minimal local formatter so the POS
// screen still displays money sanely in the meantime.

const CURRENCY_MINOR_DIGITS: Record<string, number> = {
  RSD: 2,
  EUR: 2,
  USD: 2,
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  RSD: 'din.',
  EUR: '€',
  USD: '$',
}

/**
 * Formats a minor-unit integer amount (e.g. 150000 => "1.500,00 din.") for
 * display.
 */
export function formatMinor(amountMinor: number, currencyCode: string): string {
  const digits = CURRENCY_MINOR_DIGITS[currencyCode] ?? 2
  const major = amountMinor / 10 ** digits
  const formatted = new Intl.NumberFormat('sr-RS', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(major)
  const symbol = CURRENCY_SYMBOLS[currencyCode] ?? currencyCode
  return `${formatted} ${symbol}`
}
