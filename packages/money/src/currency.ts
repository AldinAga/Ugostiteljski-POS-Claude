/**
 * Currency Registry
 *
 * Comprehensive currency support for international operations.
 * All monetary values are stored in minor units (integer) to avoid floating-point errors.
 */

import { CurrencyCode } from '@pos/contracts';

/**
 * Extended currency information
 */
export interface Currency {
  readonly code: CurrencyCode;
  readonly minorUnitDigits: number;
  readonly symbol: string;
  readonly symbolPosition: 'before' | 'after';
  readonly decimalSeparator: string;
  readonly thousandsSeparator: string;
  readonly name: string;
  readonly namePlural: string;
}

/**
 * Full currency registry with formatting information
 */
export const CURRENCY_REGISTRY: Readonly<Record<CurrencyCode, Currency>> = {
  RSD: {
    code: 'RSD',
    minorUnitDigits: 2,
    symbol: 'din.',
    symbolPosition: 'after',
    decimalSeparator: ',',
    thousandsSeparator: '.',
    name: 'Serbian Dinar',
    namePlural: 'Serbian Dinars',
  },
  EUR: {
    code: 'EUR',
    minorUnitDigits: 2,
    symbol: '€',
    symbolPosition: 'before',
    decimalSeparator: ',',
    thousandsSeparator: '.',
    name: 'Euro',
    namePlural: 'Euros',
  },
  USD: {
    code: 'USD',
    minorUnitDigits: 2,
    symbol: '$',
    symbolPosition: 'before',
    decimalSeparator: '.',
    thousandsSeparator: ',',
    name: 'US Dollar',
    namePlural: 'US Dollars',
  },
  GBP: {
    code: 'GBP',
    minorUnitDigits: 2,
    symbol: '£',
    symbolPosition: 'before',
    decimalSeparator: '.',
    thousandsSeparator: ',',
    name: 'British Pound',
    namePlural: 'British Pounds',
  },
  CHF: {
    code: 'CHF',
    minorUnitDigits: 2,
    symbol: 'CHF',
    symbolPosition: 'before',
    decimalSeparator: '.',
    thousandsSeparator: "'",
    name: 'Swiss Franc',
    namePlural: 'Swiss Francs',
  },
  HRK: {
    code: 'HRK',
    minorUnitDigits: 2,
    symbol: 'kn',
    symbolPosition: 'after',
    decimalSeparator: ',',
    thousandsSeparator: '.',
    name: 'Croatian Kuna',
    namePlural: 'Croatian Kunas',
  },
  BAM: {
    code: 'BAM',
    minorUnitDigits: 2,
    symbol: 'KM',
    symbolPosition: 'after',
    decimalSeparator: ',',
    thousandsSeparator: '.',
    name: 'Bosnia-Herzegovina Convertible Mark',
    namePlural: 'Bosnia-Herzegovina Convertible Marks',
  },
} as const;

/**
 * Gets currency information
 */
export function getCurrency(code: CurrencyCode): Currency {
  return CURRENCY_REGISTRY[code];
}

/**
 * Gets the minor unit multiplier for a currency
 */
export function getMinorUnitMultiplier(code: CurrencyCode): number {
  return Math.pow(10, CURRENCY_REGISTRY[code].minorUnitDigits);
}

/**
 * Checks if a currency code is supported
 */
export function isSupportedCurrency(code: string): code is CurrencyCode {
  return code in CURRENCY_REGISTRY;
}

/**
 * Gets all supported currency codes
 */
export function getSupportedCurrencies(): readonly CurrencyCode[] {
  return Object.keys(CURRENCY_REGISTRY) as CurrencyCode[];
}
