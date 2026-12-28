/*
 * Number and date formatting is done by hand, not with Intl, on purpose:
 * Hermes ships without full ICU on Android, and where Intl does exist the
 * 'sr-RS' locale renders Cyrillic month names ("септембар") while every other
 * string in this app is Latin. Serbian conventions: '.' groups thousands, ','
 * separates decimals, dates are "28. sep 2026.".
 */

import { belgradeParts } from './belgradeTime';

/** "1234567" -> "1.234.567" for a non-negative integer string. */
const groupThousands = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.');

/** Serbian-style number with a fixed number of decimals, e.g. 19850 -> "19.850,00". */
export const formatNumber = (value: number, decimals = 0): string => {
  if (!Number.isFinite(value)) return '–';
  const sign = value < 0 ? '-' : '';
  const fixed = Math.abs(value).toFixed(decimals);
  const [int, frac] = fixed.split('.');
  const out = sign + groupThousands(int) + (frac ? `,${frac}` : '');
  // "-0" after rounding is just 0.
  return /^-0(,0+)?$/.test(out) ? out.slice(1) : out;
};

/**
 * THE money formatter: integer MINOR units (para) -> "19.850,00 RSD".
 * Integer math, no float drift. Every money value cloud-api returns is an
 * integer in minor units (Phase 6 §37 forbids floating-point money).
 */
export const formatMinorExact = (minor: number | null | undefined, currency = 'RSD') => {
  const m = Math.round(minor ?? 0);
  const abs = Math.abs(m);
  const out = `${groupThousands(String(Math.floor(abs / 100)))},${String(abs % 100).padStart(2, '0')}`;
  return `${m < 0 ? '-' : ''}${out} ${currency}`;
};

/** Same format and same helper; kept as the name callers already use for minor units. */
export const formatMinor = formatMinorExact;

/** Major-unit amount (the dashboard/restaurants endpoints send these): 19850 -> "19.850,00 RSD". */
export const formatCurrency = (amount: number, currency = 'RSD') =>
  formatMinorExact(Math.round(amount * 100), currency);

/**
 * Formats a quantity in a product's unit of measure. Unlike money these are
 * genuinely fractional (0.5 kg), so trailing zeros are trimmed.
 */
export const formatQuantity = (value: number) => {
  const s = formatNumber(value, 3);
  return s.includes(',') ? s.replace(/0+$/, '').replace(/,$/, '') : s;
};

const MONTHS_SHORT = [
  'jan',
  'feb',
  'mar',
  'apr',
  'maj',
  'jun',
  'jul',
  'avg',
  'sep',
  'okt',
  'nov',
  'dec',
];

const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * Dates in Latin script, Europe/Belgrade time (not the phone's zone). 'short' -> "28.09.2026.",
 * 'long' -> "28. sep 2026. u 18:48".
 */
export const formatDate = (date: string | Date, format = 'short') => {
  const d = typeof date === 'string' ? new Date(date) : date;
  const p = belgradeParts(d);
  if (!p) return '–';

  if (format === 'short') {
    return `${pad2(p.day)}.${pad2(p.month)}.${p.year}.`;
  }

  return `${p.day}. ${MONTHS_SHORT[p.month - 1]} ${p.year}. u ${pad2(p.hours)}:${pad2(p.minutes)}`;
};

/**
 * Business date 'YYYY-MM-DD' -> "17.11.2026." by slicing the string. No Date
 * object on purpose: parsing would shift the day by the device's UTC offset.
 * Anything that is not a plain ISO day is returned unchanged.
 */
export const formatIsoDay = (iso: string): string => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return m ? `${m[3]}.${m[2]}.${m[1]}.` : iso;
};

/** "18:48" in Europe/Belgrade time. */
export const formatTime = (date: string | Date) => {
  const d = typeof date === 'string' ? new Date(date) : date;
  const p = belgradeParts(d);
  if (!p) return '–';
  return `${pad2(p.hours)}:${pad2(p.minutes)}`;
};

/**
 * Serbian plural for "račun" (receipt/bill): 1/21/31... "račun", everything
 * else "računa" — the genitive singular (2-4) and genitive plural (5+, 0)
 * forms are spelled identically for this noun, unlike "porudžbina"
 * (see alertPresentation.ts's ordersWord), so two branches suffice.
 * e.g. accountWord(1) -> "račun", accountWord(2) -> "računa", accountWord(5) -> "računa".
 */
export const accountWord = (n: number): string => {
  const mod10 = n % 10;
  const mod100 = n % 100;
  return mod10 === 1 && mod100 !== 11 ? 'račun' : 'računa';
};

/**
 * Utility for validating email format
 */
export const isValidEmail = (email: string) => {
  const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return re.test(email);
};

/**
 * Utility for checking if a value is empty
 */
export const isEmpty = (value: any) => {
  return (
    value === null ||
    value === undefined ||
    (typeof value === 'string' && value.trim() === '') ||
    (Array.isArray(value) && value.length === 0) ||
    (typeof value === 'object' && Object.keys(value).length === 0)
  );
};
