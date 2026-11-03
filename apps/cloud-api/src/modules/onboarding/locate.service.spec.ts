import { BadRequestException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { LocateService, fingerprintOf, normalizeLanUrl } from './locate.service';
import { CLAIM_CODE_TTL_MS, generateClaimCode, normalizeClaimCode } from './claim-code';

// The database behaviour (code required, tenant scoping, announcement window) is proven against
// real SQL in test/postgres/locate.postgres.spec.ts. What is checkable without a database is
// that a malformed code never reaches one, and the shape of the addresses we accept.
// The site gateway computes the same four characters from its own copy of the secret
// (apps/site-gateway/src/components/announce-worker.ts) and asserts this exact pair, so the two
// implementations cannot drift apart unnoticed.
describe('fingerprintOf', () => {
  it('maps a fixed secret to the pair the gateway test pins', () => {
    const secretHash = crypto.createHash('sha256').update('ab'.repeat(32)).digest('hex');
    expect(fingerprintOf(secretHash)).toBe('H4B5');
  });
});

describe('LocateService without a database', () => {
  const throwingDb = new Proxy(
    {},
    {
      get() {
        throw new Error('the database must not be touched');
      },
    }
  );

  it.each(['', 'abc', '0O1I0O1I', 'K7QM3XP', 'K7QM3XPAA', '<script>'])(
    'malformed code %p is not_found without a database read',
    async (code) => {
      const service = new LocateService(throwingDb, () => new Date());
      await expect(service.locate(code, '1.1.1.1')).resolves.toEqual({
        kind: 'none',
        reason: 'not_found',
      });
    }
  );

  describe('normalizeLanUrl', () => {
    it.each([
      ['http://192.168.1.5:3100', 'http://192.168.1.5:3100'],
      ['http://192.168.1.5:3100/some/path?x=1', 'http://192.168.1.5:3100'],
      ['http://10.0.0.2', 'http://10.0.0.2'],
      ['http://172.16.4.4:8080', 'http://172.16.4.4:8080'],
      ['http://pos-box.local:3100', 'http://pos-box.local:3100'],
      ['https://192.168.0.9', 'https://192.168.0.9'],
    ])('accepts %s', (input, expected) => {
      expect(normalizeLanUrl(input)).toBe(expected);
    });

    it.each([
      'http://evil.example.com',
      'http://8.8.8.8',
      'http://172.32.0.1',
      'javascript:alert(1)',
      'ftp://192.168.1.5',
      'http://user:pw@192.168.1.5',
      'not a url',
      '',
    ])('refuses %p', (input) => {
      expect(() => normalizeLanUrl(input)).toThrow(BadRequestException);
    });
  });
});

describe('claim code', () => {
  it('normalizeClaimCode uppercases and strips everything outside the alphabet', () => {
    expect(normalizeClaimCode('abcd-efgh ')).toBe('ABCDEFGH');
    expect(normalizeClaimCode('ab cd\tEF_gh')).toBe('ABCDEFGH');
    // 0, 1, O and I are not in the alphabet, so they are dropped rather than guessed at.
    expect(normalizeClaimCode('0O1I-ab23')).toBe('AB23');
  });

  it('generateClaimCode makes 8 characters from the pairing alphabet and varies', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const code = generateClaimCode();
      expect(code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
      seen.add(code);
    }
    expect(seen.size).toBeGreaterThan(45);
  });

  it('lives for 15 minutes', () => {
    expect(CLAIM_CODE_TTL_MS).toBe(15 * 60_000);
  });
});
