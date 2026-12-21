// The Centralni Admin address rules exist twice in JavaScript (build.mjs for the build, configure.ts
// for the wizard value) and once in Pascal (gateway.iss). This table keeps the two JavaScript copies
// identical; the Pascal copy is checked by hand in Windows Sandbox (see README).
import { describe, expect, it } from 'vitest';
import { centralAdminUrlProblem as forConfigure } from '../src/installer/configure.ts';
import { centralAdminUrlProblem as forBuild } from './build.mjs';

// [address, acceptable in production, acceptable outside production]
const CASES = [
  ['https://admin.ald1n.com', true, true],
  ['https://admin.ald1n.com/', true, true],
  ['https://admin.ald1n.com:8443', true, true],
  ['https://203.0.113.7', true, true],
  ['http://admin.ald1n.com', false, true],
  ['http://192.168.1.199:3100', false, true],
  ['https://admin.stg.ald1n.com', false, true],
  ['https://staging.ald1n.com', false, true],
  ['https://nas.local', false, true],
  ['https://nas.lan', false, true],
  ['https://localhost', false, true],
  ['https://admin', false, true],
  ['https://10.0.0.5', false, true],
  ['https://172.16.4.1', false, true],
  ['https://172.32.4.1', true, true],
  ['https://192.168.1.199', false, true],
  ['https://127.0.0.1', false, true],
  ['https://169.254.1.1', false, true],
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
      for (const [problem, expected] of [
        [(o) => forBuild(address, o), null],
        [(o) => forConfigure(address, o), null],
      ]) {
        expect(problem({ production: true }) === expected).toBe(production);
        expect(problem({ production: false }) === expected).toBe(other);
      }
    });
  }
});
