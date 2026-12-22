import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_ALLOWLIST } from './hard-lock.js';
import {
  checkHardLockAllowlist,
  hardLockAllowlistWarning,
  logHardLockAllowlist,
} from './hard-lock-allowlist-check.js';

const check = (v: string | undefined) =>
  checkHardLockAllowlist({ ENTITLEMENT_HARD_LOCK_ACTIONS: v });
const NONE = { missingDefaults: [], criticalMissing: [], unknown: [] };
const DEFAULT = DEFAULT_ALLOWLIST.join(',');

describe('checkHardLockAllowlist', () => {
  it.each([
    ['unset', undefined],
    ['empty (falls back to the default)', ''],
    ['whitespace and commas only', ' , ,  '],
    ['the default list', DEFAULT],
    ['the default plus extras', `${DEFAULT},health`],
    ['the default with odd spacing', DEFAULT.split(',').join(' , ')],
  ])('reports nothing for %s', (_n, v) => {
    expect(check(v)).toEqual(NONE);
  });

  it('flags a list without close_order as critical and missing', () => {
    const r = check(DEFAULT_ALLOWLIST.filter((a) => a !== 'close_order').join(','));
    expect(r.missingDefaults).toEqual(['close_order']);
    expect(r.criticalMissing).toEqual(['close_order']);
    expect(r.unknown).toEqual([]);
  });

  it('flags a list without refresh_entitlement as critical and missing', () => {
    const r = check(DEFAULT_ALLOWLIST.filter((a) => a !== 'refresh_entitlement').join(','));
    expect(r.missingDefaults).toEqual(['refresh_entitlement']);
    expect(r.criticalMissing).toEqual(['refresh_entitlement']);
  });

  it('reports everything else as missing but not critical when only the others are left out', () => {
    const r = check('close_order,refresh_entitlement');
    expect(r.criticalMissing).toEqual([]);
    expect(r.missingDefaults).toEqual([
      'print_receipt',
      'login',
      'logout',
      'subscription_status',
      'health',
      'kds_bump',
      'cash_session',
    ]);
  });

  it('flags "health,login" as missing both critical actions', () => {
    const r = check('health,login');
    expect(r.criticalMissing).toEqual(['close_order', 'refresh_entitlement']);
    expect(r.missingDefaults).toEqual([
      'close_order',
      'print_receipt',
      'logout',
      'refresh_entitlement',
      'subscription_status',
      'kds_bump',
      'cash_session',
    ]);
  });

  it('reports a list that lacks only cash_session as missing but not critical', () => {
    const r = check(DEFAULT_ALLOWLIST.filter((a) => a !== 'cash_session').join(','));
    expect(r.missingDefaults).toEqual(['cash_session']);
    expect(r.criticalMissing).toEqual([]);
  });

  it('flags a typo as unknown and as a missing close_order', () => {
    const r = check(`${DEFAULT.replace('close_order', 'close_orders')}`);
    expect(r.unknown).toEqual(['close_orders']);
    expect(r.criticalMissing).toEqual(['close_order']);
  });

  it('accepts an unknown name next to the full default as only "unknown"', () => {
    expect(check(`${DEFAULT},kds_bumpp`)).toEqual({ ...NONE, unknown: ['kds_bumpp'] });
  });
});

describe('hardLockAllowlistWarning', () => {
  it('is null when fine and a Serbian sentence naming the missing actions otherwise', () => {
    expect(hardLockAllowlistWarning({ ENTITLEMENT_HARD_LOCK_ACTIONS: undefined })).toBeNull();
    const w = hardLockAllowlistWarning({ ENTITLEMENT_HARD_LOCK_ACTIONS: 'health,close_orders' });
    expect(w).toMatch(
      /^Lista dozvoljenih akcija pri zaključavanju je pregažena: nedostaju close_order, /
    );
    expect(w).toContain('close_orders');
  });
});

describe('logHardLockAllowlist', () => {
  function run(v: string | undefined) {
    const calls: Array<{ level: string; msg: string }> = [];
    const logger = {
      warn: (_o: unknown, msg: string) => calls.push({ level: 'warn', msg }),
      error: (_o: unknown, msg: string) => calls.push({ level: 'error', msg }),
    };
    logHardLockAllowlist({ ENTITLEMENT_HARD_LOCK_ACTIONS: v }, logger as never);
    return calls;
  }

  it('logs nothing for unset, empty, default and default-plus-extras', () => {
    for (const v of [undefined, '', '  ', DEFAULT, `${DEFAULT},health`]) {
      expect(run(v)).toEqual([]);
    }
  });

  it('warns, without throwing, when a non-critical default is missing', () => {
    const calls = run(DEFAULT_ALLOWLIST.filter((a) => a !== 'print_receipt').join(','));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ level: 'warn' });
    expect(calls[0].msg).toContain('print_receipt');
    expect(calls[0].msg).toMatch(/will not be able to take payment, print receipts or refresh/);
  });

  it('logs at ERROR when close_order or refresh_entitlement is missing, and still warns', () => {
    const calls = run('health,login');
    expect(calls.filter((c) => c.level === 'error')).toHaveLength(1);
    expect(calls.find((c) => c.level === 'error')!.msg).toMatch(/close_order, refresh_entitlement/);
    expect(calls.filter((c) => c.level === 'warn')).toHaveLength(1);
  });

  it('warns about a typo as an unknown action', () => {
    const calls = run(`${DEFAULT},close_orders`);
    expect(calls).toHaveLength(1);
    expect(calls[0].level).toBe('warn');
    expect(calls[0].msg).toContain('close_orders');
  });
});

describe('startup wiring', () => {
  // main.ts is not importable without booting the gateway (same trade-off as hard-lock.test.ts),
  // so the call is pinned in its source: before the HardLockManager is built.
  it('main.ts calls logHardLockAllowlist(config, logger) before creating the HardLockManager', () => {
    const main = readFileSync(new URL('../main.ts', import.meta.url), 'utf8');
    const call = main.search(/logHardLockAllowlist\(\s*config\s*,\s*logger\s*\)/);
    expect(call).toBeGreaterThan(-1);
    expect(call).toBeLessThan(main.indexOf('new HardLockManager('));
  });
});
