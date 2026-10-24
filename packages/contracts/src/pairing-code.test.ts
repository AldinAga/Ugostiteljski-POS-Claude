import { describe, expect, it } from 'vitest';
import {
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_LENGTH,
  formatCode,
  generatePairingCode,
  isWellFormedCode,
  normalizeCode,
} from './pairing-code';

describe('pairing code', () => {
  it('generatePairingCode yields 8 characters from the alphabet', () => {
    expect(PAIRING_CODE_LENGTH).toBe(8);
    for (let i = 0; i < 1000; i++) {
      expect(generatePairingCode()).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    }
  });

  it('alphabet length divides 256', () => {
    // The modulo in generatePairingCode is only unbiased because of this.
    expect(256 % PAIRING_CODE_ALPHABET.length).toBe(0);
  });

  it('normalizeCode strips spaces and hyphens and uppercases', () => {
    expect(normalizeCode(' k7qm-3xpa ')).toBe('K7QM3XPA');
  });

  it('a typed zero is refused, not guessed', () => {
    expect(isWellFormedCode('K7QM0XPA')).toBe(false);
    expect(isWellFormedCode('K7QM1XPA')).toBe(false);
  });

  it('accepts a well-formed code in display form', () => {
    expect(isWellFormedCode('k7qm 3xpa')).toBe(true);
    expect(isWellFormedCode('K7QM3XP')).toBe(false);
  });

  it('formatCode groups 4 + 4', () => {
    expect(formatCode('K7QM3XPA')).toBe('K7QM 3XPA');
  });
});
