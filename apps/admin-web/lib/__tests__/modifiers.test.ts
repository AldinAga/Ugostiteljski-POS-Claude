import { describe, expect, it } from 'vitest';
import {
  diffGroupIds,
  modifierErrorMessage,
  parseGroupForm,
  parsePriceDeltaMinor,
} from '../modifiers';

const base = {
  code: 'pecenost',
  name: 'Pečenost',
  minSelect: '0',
  maxSelect: '1',
  isRequired: false,
};

describe('parseGroupForm', () => {
  it('odbija min veći od max', () => {
    const r = parseGroupForm({ ...base, minSelect: '3', maxSelect: '2' });
    expect(r.ok).toBe(false);
  });
  it('prihvata min == max i šalje najviše kao broj', () => {
    expect(parseGroupForm({ ...base, minSelect: '1', maxSelect: '1' }).ok).toBe(true);
    const r = parseGroupForm({ ...base, maxSelect: '3' });
    expect(r.ok && r.value.maxSelect).toBe(3);
  });
  it('odbija prazan i nenumerički max, jer backend nema "bez ograničenja"', () => {
    expect(parseGroupForm({ ...base, maxSelect: '' }).ok).toBe(false);
    expect(parseGroupForm({ ...base, maxSelect: 'x' }).ok).toBe(false);
  });
  it('traži naziv i šifru', () => {
    expect(parseGroupForm({ ...base, name: ' ' }).ok).toBe(false);
    expect(parseGroupForm({ ...base, code: '' }).ok).toBe(false);
  });
});

describe('pomoćne funkcije', () => {
  it('parsira doplatu u minor jedinice', () => {
    expect(parsePriceDeltaMinor('1,50')).toBe(150);
    expect(parsePriceDeltaMinor('-0.5')).toBe(-50);
    expect(parsePriceDeltaMinor('')).toBe(0);
    expect(parsePriceDeltaMinor('abc')).toBeNull();
  });
  it('mapira 409 i 400 na srpski', () => {
    expect(modifierErrorMessage({ status: 409 })).toMatch(/Šifra/);
    expect(modifierErrorMessage({ status: 400 })).toMatch(/najmanji/i);
  });
  it('razlika dodeljenih grupa', () => {
    expect(diffGroupIds(['a', 'b'], ['b', 'c'])).toEqual({ add: ['c'], remove: ['a'] });
  });
});
