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

/** 123400 -> "1.234,00" (no currency; for table cells under a currency header). */
export function formatMinorAmount(minor: number | null | undefined): string {
  const value = Number.isFinite(minor) ? Math.round(minor as number) : 0;
  const abs = Math.abs(value);
  const whole = groupThousands(String(Math.floor(abs / 100)));
  const para = String(abs % 100).padStart(2, '0');
  return `${value < 0 ? '-' : ''}${whole},${para}`;
}

/** 123400 -> "1.234,00 din."; unknown (null/undefined/NaN) -> "—", never 0. */
export function formatDin(minor: number | null | undefined): string {
  if (minor === null || minor === undefined || !Number.isFinite(minor)) return '—';
  return `${formatMinorAmount(minor)} din.`;
}

/** RSD is shown as "din.", any other currency keeps its code. */
export function formatMoney(minor: number | null | undefined, currency = 'RSD'): string {
  return currency === 'RSD' ? formatDin(minor) : formatMinorMoney(minor, currency);
}

/**
 * Editable text for a price field, no grouping: 123450 -> "1234,50". Integer math.
 * Unknown (null/undefined/NaN) is an empty field, never "0,00": a form prefilled with
 * zero could be saved as a real price of zero.
 */
export function formatMinorInput(minor: number | null | undefined): string {
  if (minor === null || minor === undefined || !Number.isFinite(minor)) return '';
  return formatMinorAmount(minor).replace(/\./g, '');
}

/** 123400 -> "1.234,00 RSD". */
export function formatMinorMoney(minor: number | null | undefined, currency = 'RSD'): string {
  return `${formatMinorAmount(minor)} ${currency}`;
}

/**
 * Quantities arrive as numeric strings ("5.000000", "2.5"). Trailing zeros are
 * dropped and the decimal separator is a comma: "5.000000" -> "5", "2.50" -> "2,5".
 * Unparseable input is shown as-is rather than hidden.
 */
export function formatQuantity(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  const text = String(value).trim();
  if (!/^-?\d+(\.\d+)?$/.test(text)) return text;
  const [signed, frac = ''] = text.split('.');
  const sign = signed.startsWith('-') ? '-' : '';
  const whole = groupThousands(signed.replace('-', ''));
  const trimmed = frac.replace(/0+$/, '');
  return `${sign}${whole}${trimmed ? `,${trimmed}` : ''}`;
}

/** "2026-10-12" (or an ISO timestamp) -> "12.10.2026." — string slicing, no timezone shift. */
export function formatIsoDate(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '');
  return m ? `${m[3]}.${m[2]}.${m[1]}.` : (iso ?? '—');
}

const METHOD_LABELS: Record<string, string> = {
  cash: 'Gotovina',
  card: 'Kartica',
};

/** Unknown method types are shown by their raw key, never hidden or guessed at. */
export function paymentMethodLabel(methodType: string): string {
  return METHOD_LABELS[methodType] ?? methodType;
}

export const UNIT_TYPE_LABELS: Record<string, string> = {
  weight: 'Težina',
  volume: 'Zapremina',
  count: 'Komadi',
  length: 'Dužina',
  other: 'Ostalo',
};

/** Unknown unit types are shown by their raw key, never hidden or guessed at. */
export function unitTypeLabel(type: string): string {
  return Object.hasOwn(UNIT_TYPE_LABELS, type) ? UNIT_TYPE_LABELS[type] : type;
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
