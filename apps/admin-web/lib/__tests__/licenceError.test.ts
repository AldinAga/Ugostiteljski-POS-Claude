import { describe, expect, it } from 'vitest';
import { http } from '@/lib/__tests__/httpError';
import { BLOCKED_TEXT } from '@/lib/licence';
import { isLicenceError, licenceErrorText } from '@/lib/licenceError';

describe('isLicenceError / licenceErrorText', () => {
  it('recognises only a 402', () => {
    expect(isLicenceError(http(402, 'subscription_expired'))).toBe(true);
    expect(isLicenceError(http(500))).toBe(false);
    expect(isLicenceError(new Error('x'))).toBe(false);
    expect(isLicenceError(null)).toBe(false);
  });

  it('uses the Serbian licence text for 402 and the fallback for anything else', () => {
    expect(licenceErrorText(http(402, 'subscription_expired'), 'opšta')).toMatch(/istekla/);
    expect(licenceErrorText(http(402, 'licence_blocked'), 'opšta')).toBe(BLOCKED_TEXT);
    expect(licenceErrorText(http(402, 'licence_blocked'), 'opšta')).not.toMatch(/istekla/);
    expect(licenceErrorText(http(500), 'opšta')).toBe('opšta');
    expect(licenceErrorText(undefined, null)).toBeNull();
  });
});
