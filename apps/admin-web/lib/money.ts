/**
 * Money and payment-method helpers for the reports UI.
 *
 * Formatting is done by hand rather than with Intl: 'sr-RS' depends on the
 * ICU build of the runtime (and switches scripts for dates), so the same
 * amount could print differently in a test, in the Docker image and in the
 * browser. Serbian convention: '.' groups thousands, ',' separates decimals.
 * Integer math only — money is minor units, never floats.
 */

const groupThousands = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.');

/** 123400 -> "1.234,00 RSD". */
export function formatMinorMoney(minor: number | null | undefined, currency = 'RSD'): string {
  const value = Number.isFinite(minor) ? Math.round(minor as number) : 0;
  const abs = Math.abs(value);
  const whole = groupThousands(String(Math.floor(abs / 100)));
  const para = String(abs % 100).padStart(2, '0');
  return `${value < 0 ? '-' : ''}${whole},${para} ${currency}`;
}

const METHOD_LABELS: Record<string, string> = {
  cash: 'Gotovina',
  card: 'Kartica',
};

/** Unknown method types are shown by their raw key, never hidden or guessed at. */
export function paymentMethodLabel(methodType: string): string {
  return METHOD_LABELS[methodType] ?? methodType;
}

/** Percentage 0..100; a zero total (closed day) is 0, not NaN. */
export function shareOfTotal(part: number, total: number): number {
  if (!(total > 0)) return 0;
  return (part / total) * 100;
}

/** 71.23 -> "71,2%" (Serbian decimal comma, one decimal). */
export function formatShare(percent: number): string {
  return `${percent.toFixed(1).replace('.', ',')}%`;
}
