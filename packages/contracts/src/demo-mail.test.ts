import { describe, expect, it } from 'vitest';
import { demoMailRecipient, parseDemoMailAllowlist } from './demo-mail';

const OK = 'owner-demo@example.test';

describe('parseDemoMailAllowlist', () => {
  it('canonicalises one plain address and tolerates surrounding whitespace', () => {
    expect(parseDemoMailAllowlist(`  Owner-Demo@Example.Test \n`).address).toBe(OK);
  });

  it('is off when unset or blank, without a problem', () => {
    expect(parseDemoMailAllowlist(undefined)).toEqual({ address: null });
    expect(parseDemoMailAllowlist('  ')).toEqual({ address: null });
  });

  it.each([
    'a@example.test,b@example.test',
    'a@example.test;b@example.test',
    'Name <a@example.test>',
    'a b@example.test',
    'kKa@example.test',
    'a@example',
  ])('rejects %j and reports a problem', (raw) => {
    const r = parseDemoMailAllowlist(raw);
    expect(r.address).toBeNull();
    expect(r.problem).toMatch(/DEMO_MAIL_ALLOWLIST/);
  });
});

describe('demoMailRecipient', () => {
  it('returns the canonical allowlist value for a case-different match', () => {
    expect(demoMailRecipient('OWNER-demo@Example.TEST', OK)).toBe(OK);
  });

  it('blocks everything when the allowlist is off', () => {
    expect(demoMailRecipient(OK, null)).toBeNull();
  });

  it.each([
    [`${OK}\n`],
    [`${OK}\r\n`],
    [` ${OK}`],
    ['owner-demo@example.test,other@example.test'],
    ['owner-demo@examplK.test'],
    ['other@example.test'],
  ])('blocks %j', (to) => {
    expect(demoMailRecipient(to, OK)).toBeNull();
  });

  it('a Kelvin-sign look-alike of the allowlisted address is not a match', () => {
    const real = 'kitchen-demo@example.test';
    const kelvin = real.replace('k', 'K');
    expect(kelvin).not.toBe(real);
    expect(kelvin.toLowerCase()).toBe(real);
    expect(demoMailRecipient(kelvin, real)).toBeNull();
  });
});
