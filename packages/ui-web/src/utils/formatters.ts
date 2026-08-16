/**
 * Currency formatter for POS system
 * Supports multiple locales and currencies
 */

export interface CurrencyFormatOptions {
  locale?: string;
  currency?: string;
  showSymbol?: boolean;
}

const DEFAULT_LOCALE = 'hr-HR';
const DEFAULT_CURRENCY = 'EUR';

/**
 * Format a number as currency
 */
export function formatCurrency(
  amount: number,
  options: CurrencyFormatOptions = {}
): string {
  const {
    locale = DEFAULT_LOCALE,
    currency = DEFAULT_CURRENCY,
    showSymbol = true,
  } = options;

  const formatter = new Intl.NumberFormat(locale, {
    style: showSymbol ? 'currency' : 'decimal',
    currency: showSymbol ? currency : undefined,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  return formatter.format(amount);
}

/**
 * Parse currency string back to number
 */
export function parseCurrency(value: string): number {
  // Remove currency symbols and whitespace
  const cleaned = value.replace(/[^\d,.-]/g, '').replace(',', '.');
  return parseFloat(cleaned) || 0;
}

/**
 * Date formatter utilities
 */
export interface DateFormatOptions {
  locale?: string;
  format?: 'short' | 'medium' | 'long' | 'time' | 'datetime';
}

/**
 * Format a date
 */
export function formatDate(
  date: Date | string | number,
  options: DateFormatOptions = {}
): string {
  const { locale = DEFAULT_LOCALE, format = 'medium' } = options;
  const dateObj = new Date(date);

  const formatOptions: Intl.DateTimeFormatOptions = {};

  switch (format) {
    case 'short':
      formatOptions.dateStyle = 'short';
      break;
    case 'medium':
      formatOptions.dateStyle = 'medium';
      break;
    case 'long':
      formatOptions.dateStyle = 'long';
      break;
    case 'time':
      formatOptions.timeStyle = 'short';
      break;
    case 'datetime':
      formatOptions.dateStyle = 'short';
      formatOptions.timeStyle = 'short';
      break;
  }

  return new Intl.DateTimeFormat(locale, formatOptions).format(dateObj);
}

/**
 * Format time with optional seconds
 */
export function formatTime(
  date: Date | string | number,
  showSeconds = false
): string {
  const dateObj = new Date(date);
  const options: Intl.DateTimeFormatOptions = {
    hour: '2-digit',
    minute: '2-digit',
    second: showSeconds ? '2-digit' : undefined,
  };
  return new Intl.DateTimeFormat(DEFAULT_LOCALE, options).format(dateObj);
}

/**
 * Number formatter utilities
 */
export interface NumberFormatOptions {
  locale?: string;
  decimals?: number;
}

/**
 * Format a number with thousand separators
 */
export function formatNumber(
  value: number,
  options: NumberFormatOptions = {}
): string {
  const { locale = DEFAULT_LOCALE, decimals = 0 } = options;

  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(value);
}

/**
 * Format a percentage
 */
export function formatPercent(
  value: number,
  decimals = 0
): string {
  return `${formatNumber(value, { decimals })}%`;
}

/**
 * Format quantity with optional unit
 */
export function formatQuantity(
  quantity: number,
  unit?: string
): string {
  const formatted = formatNumber(quantity, { decimals: quantity % 1 === 0 ? 0 : 2 });
  return unit ? `${formatted} ${unit}` : formatted;
}
