import { describe, expect, it } from 'vitest';
import { protectSecret, unprotectSecret } from './dpapi.js';

const win = process.platform === 'win32';

describe('dpapi', () => {
  it.runIf(win)('round-trips and stores neither the plain text nor a readable form', () => {
    const plain = 'cred-' + 'a1b2c3d4'.repeat(8);
    const stored = protectSecret(plain);
    expect(stored.startsWith('dpapi:v1:')).toBe(true);
    expect(stored).not.toContain(plain);
    expect(unprotectSecret(stored)).toBe(plain);
  });

  it.runIf(win)('refuses a corrupted protected value instead of returning ciphertext', () => {
    expect(() => unprotectSecret('dpapi:v1:AAAA')).toThrow(/DPAPI/);
  });

  it.runIf(!win)('is the identity off Windows', () => {
    expect(protectSecret('plain')).toBe('plain');
    expect(unprotectSecret('plain')).toBe('plain');
  });

  it.runIf(!win)('refuses a Windows-protected value off Windows instead of returning it', () => {
    expect(() => unprotectSecret('dpapi:v1:AAAA')).toThrow(/DPAPI/);
  });

  it('passes a legacy plain value through unchanged', () => {
    expect(unprotectSecret('f'.repeat(64))).toBe('f'.repeat(64));
  });
});
