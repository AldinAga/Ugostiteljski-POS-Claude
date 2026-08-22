/**
 * Utility for formatting currency in RSD
 */
export const formatCurrency = (amount: number, locale = 'sr-RS', currency = 'RSD') => {
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: currency,
    maximumFractionDigits: 0,
  }).format(amount);
};

/**
 * Formats an integer MINOR-unit amount (para) as currency.
 *
 * Every money value cloud-api's analytics endpoints return is an integer in
 * minor units (Phase 6 §37 forbids floating-point money), so callers must not
 * hand those straight to formatCurrency — which expects major units.
 */
export const formatMinor = (minor: number | null | undefined, locale = 'sr-RS', currency = 'RSD') =>
  formatCurrency((minor ?? 0) / 100, locale, currency);

/**
 * Formats a quantity in a product's unit of measure. Unlike money these are
 * genuinely fractional (0.5 kg), so trailing zeros are trimmed.
 */
export const formatQuantity = (value: number, locale = 'sr-RS') =>
  new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }).format(value);

/**
 * Utility for formatting dates
 */
export const formatDate = (date: string | Date, format = 'short') => {
  const d = typeof date === 'string' ? new Date(date) : date;

  if (format === 'short') {
    return d.toLocaleDateString('sr-RS');
  }

  return d.toLocaleDateString('sr-RS', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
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
