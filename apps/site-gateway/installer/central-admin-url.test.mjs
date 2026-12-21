// The Centralni Admin address rules exist twice in JavaScript (build.mjs for the build, configure.ts
// for the wizard value) and once in Pascal (gateway.iss). This table keeps the two JavaScript copies
// identical, and runs on every OS (the CLI tests in configure.test.ts are Windows-only); the Pascal
// copy is checked by hand, see "Manual check of the wizard" in the gateway README.
import { describe, expect, it } from 'vitest';
import {
  centralAdminChoice,
  centralAdminUrlProblem as forConfigure,
  mergeEnv,
} from '../src/installer/configure.ts';
import { centralAdminUrlProblem as forBuild } from './build.mjs';

// [address, acceptable in production, acceptable outside production]
const CASES = [
  ['https://admin.ald1n.com', true, true],
  ['https://admin.ald1n.com/', true, true],
  ['https://admin.ald1n.com:8443', true, true],
  ['https://admin.ald1n.com.', true, true],
  ['https://ADMIN.ald1n.com', true, true],
  ['https://pos.ald1n.com', true, true],
  ['http://admin.ald1n.com', false, true],
  ['http://192.168.1.199:3100', false, true],
  ['https://admin.stg.ald1n.com', false, true],
  ['https://admin.stg.ald1n.com.', false, true],
  ['https://staging.ald1n.com', false, true],
  ['https://ald1n.com', false, true],
  ['https://evil-ald1n.com', false, true],
  ['https://admin.ald1n.com.evil.com', false, true],
  ['https://a..ald1n.com', false, true],
  ['https://nas.local', false, true],
  ['https://nas.local.', false, true],
  ['https://nas.lan.', false, true],
  ['https://localhost', false, true],
  ['https://localhost.', false, true],
  ['https://admin', false, true],
  ['https://203.0.113.7', false, true],
  ['https://10.0.0.5', false, true],
  ['https://192.168.1.199', false, true],
  ['https://127.0.0.1', false, true],
  ['https://[::1]', false, true],
  ['https://user:pw@admin.ald1n.com', false, false],
  ['https://admin.ald1n.com/api', false, false],
  ['https://admin.ald1n.com/?x=1', false, false],
  ['https://admin.ald1n.com/#x', false, false],
  ['ftp://admin.ald1n.com', false, false],
  ['admin.ald1n.com', false, false],
  ['', false, false],
];

describe('centralAdminUrlProblem', () => {
  for (const [address, production, other] of CASES) {
    it(`${JSON.stringify(address)}: production ${production}, otherwise ${other}`, () => {
      for (const problem of [forBuild, forConfigure]) {
        expect(problem(address, { production: true }) === null).toBe(production);
        expect(problem(address, { production: false }) === null).toBe(other);
      }
    });
  }
});

describe('centralAdminChoice', () => {
  it('passes nothing through when nothing was typed', () => {
    expect(centralAdminChoice(undefined, true)).toEqual({});
    expect(centralAdminChoice('  ', true)).toEqual({});
  });

  it('normalizes an accepted address and names the reason for a refused one', () => {
    expect(centralAdminChoice(' https://admin.ald1n.com/ ', true)).toEqual({
      url: 'https://admin.ald1n.com',
    });
    expect(centralAdminChoice('https://admin.stg.ald1n.com', true).problem).toMatch(/staging/);
    expect(centralAdminChoice('https://nas.local.', true).problem).toMatch(/ald1n\.com/);
    expect(centralAdminChoice('https://nas.local.', false).url).toBe('https://nas.local.');
  });
});

describe('mergeEnv and the Centralni Admin address', () => {
  const paths = { root: 'C:\\Gateway', version: '1.4.0' };
  const valueOf = (text, key) =>
    text
      .split(/\r?\n/)
      .filter((line) => line.startsWith(`${key}=`))
      .map((line) => line.slice(key.length + 1));

  it('the address confirmed in the wizard replaces the one in .env, once', () => {
    const out = mergeEnv(
      'CENTRAL_ADMIN_URL=https://old.ald1n.com\nOWNER=1\n',
      { CENTRAL_ADMIN_URL: 'https://baked.ald1n.com' },
      paths,
      { centralAdminUrl: 'https://admin.ald1n.com' }
    );
    expect(valueOf(out, 'CENTRAL_ADMIN_URL')).toEqual(['https://admin.ald1n.com']);
    expect(out).toContain('OWNER=1');
  });

  it('without a wizard address the value in .env stays', () => {
    const out = mergeEnv(
      'CENTRAL_ADMIN_URL=https://old.ald1n.com\n',
      { CENTRAL_ADMIN_URL: 'https://baked.ald1n.com' },
      paths
    );
    expect(valueOf(out, 'CENTRAL_ADMIN_URL')).toEqual(['https://old.ald1n.com']);
  });

  it('an empty CENTRAL_ADMIN_URL= counts as absent', () => {
    for (const blank of ['CENTRAL_ADMIN_URL=', "CENTRAL_ADMIN_URL=''", 'CENTRAL_ADMIN_URL=   ']) {
      const out = mergeEnv(
        `${blank}\nOWNER=1\n`,
        { CENTRAL_ADMIN_URL: 'https://baked.ald1n.com' },
        paths
      );
      expect(valueOf(out, 'CENTRAL_ADMIN_URL')).toEqual(['https://baked.ald1n.com']);
    }
  });
});
