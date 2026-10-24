import { isValidPin, pinLookup, requirePinLookupKey } from './pin-lookup';

const KEY = 'k'.repeat(40);
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

describe('pinLookup', () => {
  it('is deterministic: the same inputs give an equal digest', () => {
    expect(pinLookup(KEY, TENANT_A, '4821')).toBe(pinLookup(KEY, TENANT_A, '4821'));
  });

  it('is tenant-bound: another tenant gives a different digest for the same PIN', () => {
    expect(pinLookup(KEY, TENANT_B, '4821')).not.toBe(pinLookup(KEY, TENANT_A, '4821'));
  });

  it('is key-bound: another key gives a different digest', () => {
    expect(pinLookup('z'.repeat(40), TENANT_A, '4821')).not.toBe(pinLookup(KEY, TENANT_A, '4821'));
  });

  it('separates PINs: two PINs of one tenant never collide', () => {
    expect(pinLookup(KEY, TENANT_A, '4821')).not.toBe(pinLookup(KEY, TENANT_A, '4822'));
  });

  it('is a 64-character hex digest, which is what the pin_lookup column holds', () => {
    expect(pinLookup(KEY, TENANT_A, '4821')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses a key shorter than 32 characters instead of hashing with a weak one', () => {
    expect(() => pinLookup('short', TENANT_A, '4821')).toThrow(/PIN_LOOKUP_KEY/);
  });
});

describe('isValidPin', () => {
  it.each(['1234', '12345', '123456', '0000'])('accepts %s', (pin) => {
    expect(isValidPin(pin)).toBe(true);
  });

  it.each(['123', '1234567', '12a4', '', ' 1234', '1234\n', '١٢٣٤'])('rejects %j', (pin) => {
    expect(isValidPin(pin)).toBe(false);
  });
});

describe('requirePinLookupKey', () => {
  it('returns the key when it has at least 32 characters', () => {
    expect(requirePinLookupKey({ PIN_LOOKUP_KEY: KEY })).toBe(KEY);
  });

  it.each([undefined, '', 'x'.repeat(31)])('throws naming PIN_LOOKUP_KEY for %j', (value) => {
    expect(() => requirePinLookupKey({ PIN_LOOKUP_KEY: value })).toThrow(/PIN_LOOKUP_KEY/);
  });
});
