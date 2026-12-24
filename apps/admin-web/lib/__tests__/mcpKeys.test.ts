import { describe, expect, it } from 'vitest';
import { formatKeyDate, mcpKeyStatus, parseExpiryDays } from '@/lib/mcpKeys';

const NOW = new Date('2030-06-15T12:00:00Z');

describe('mcpKeyStatus', () => {
  it('is active before the expiry and has not been revoked', () => {
    expect(mcpKeyStatus({ revokedAt: null, expiresAt: '2030-06-16T00:00:00Z' }, NOW)).toBe(
      'active'
    );
  });

  it('is expired at and after the expiry moment', () => {
    expect(mcpKeyStatus({ revokedAt: null, expiresAt: '2030-06-15T12:00:00Z' }, NOW)).toBe(
      'expired'
    );
    expect(mcpKeyStatus({ revokedAt: null, expiresAt: '2030-06-01T00:00:00Z' }, NOW)).toBe(
      'expired'
    );
  });

  it('shows revoked even when the key has also expired', () => {
    expect(
      mcpKeyStatus({ revokedAt: '2030-05-01T00:00:00Z', expiresAt: '2030-06-01T00:00:00Z' }, NOW)
    ).toBe('revoked');
  });
});

describe('parseExpiryDays', () => {
  it.each([
    ['90', 90],
    [' 1 ', 1],
    ['365', 365],
  ])('accepts %s', (raw, expected) => expect(parseExpiryDays(raw)).toBe(expected));

  it.each(['', '0', '366', '-5', '1.5', '9e1', 'abc'])('rejects "%s"', (raw) =>
    expect(parseExpiryDays(raw)).toBeNull()
  );
});

describe('formatKeyDate', () => {
  it('shows a dash for a missing or invalid value', () => {
    expect(formatKeyDate(null)).toBe('—');
    expect(formatKeyDate(undefined)).toBe('—');
    expect(formatKeyDate('nije datum')).toBe('—');
  });

  it('formats a real date', () => {
    expect(formatKeyDate('2030-06-15T12:00:00Z')).toMatch(/2030/);
  });
});
