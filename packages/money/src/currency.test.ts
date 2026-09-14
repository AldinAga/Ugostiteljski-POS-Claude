import { describe, it, expect } from 'vitest';
import {
  CURRENCY_REGISTRY,
  getCurrency,
  getMinorUnitMultiplier,
  isSupportedCurrency,
  getSupportedCurrencies,
} from './currency';

describe('getCurrency', () => {
  it('returns full currency metadata for a known code', () => {
    const eur = getCurrency('EUR');
    expect(eur.symbol).toBe('€');
    expect(eur.symbolPosition).toBe('before');
    expect(eur.minorUnitDigits).toBe(2);
  });
});

describe('getMinorUnitMultiplier', () => {
  it('derives the multiplier from minorUnitDigits (10^digits)', () => {
    expect(getMinorUnitMultiplier('EUR')).toBe(100);
    expect(getMinorUnitMultiplier('USD')).toBe(100);
  });
});

describe('isSupportedCurrency', () => {
  it('accepts every code in the registry', () => {
    for (const code of Object.keys(CURRENCY_REGISTRY)) {
      expect(isSupportedCurrency(code)).toBe(true);
    }
  });

  it('rejects unknown codes', () => {
    expect(isSupportedCurrency('XXX')).toBe(false);
    expect(isSupportedCurrency('')).toBe(false);
  });
});

describe('getSupportedCurrencies', () => {
  it('returns exactly the registry keys', () => {
    const supported = getSupportedCurrencies();
    expect(new Set(supported)).toEqual(new Set(Object.keys(CURRENCY_REGISTRY)));
  });
});
