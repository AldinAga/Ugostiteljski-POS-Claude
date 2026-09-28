import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALL_MODULES, MODULE_KEYS, type ModuleKey } from '@pos/module-registry';
import { entitledModuleKeys } from './plan-features';
import { PLAN_TIER_MODULES } from './plan-tiers';

const TIERS = ['free', 'starter', 'pro', 'enterprise'] as const;
const entitled = (tier: (typeof TIERS)[number]) => entitledModuleKeys(PLAN_TIER_MODULES[tier]);

describe('plan tiers (decision 2026-09-28)', () => {
  it('Free is POS basics only: no inventory, fiscalization or kitchen production', () => {
    const free = entitled('free');
    expect(free).toEqual(expect.arrayContaining(['identity', 'catalog', 'orders', 'payments']));
    expect(free).not.toContain('inventory');
    expect(free).not.toContain('fiscalization');
    expect(free).not.toContain('production');
  });

  it('Starter adds kitchen production, cash sessions, reports and notifications', () => {
    const starter = entitled('starter');
    expect(starter).toEqual(
      expect.arrayContaining(['production', 'cash', 'analytics', 'notifications'])
    );
    expect(starter).not.toContain('inventory');
  });

  it('Pro adds inventory, procurement and delivery but not fiscalization or audit', () => {
    const pro = entitled('pro');
    expect(pro).toEqual(expect.arrayContaining(['inventory', 'procurement', 'delivery']));
    expect(pro).not.toContain('fiscalization');
    expect(pro).not.toContain('audit');
  });

  it('Enterprise is entitled to every registry module', () => {
    expect(entitled('enterprise')).toEqual([...MODULE_KEYS]);
  });

  it('each tier contains the one below it', () => {
    for (let i = 1; i < TIERS.length; i++) {
      expect(entitled(TIERS[i])).toEqual(expect.arrayContaining(entitled(TIERS[i - 1])));
    }
  });

  it.each(TIERS)('%s is dependency-closed against the registry', (tier) => {
    const keys = new Set<ModuleKey>(entitled(tier));
    const missing = [...keys].flatMap((k) =>
      ALL_MODULES[k].dependencies.filter((d) => !keys.has(d)).map((d) => `${k} needs ${d}`)
    );
    expect(missing).toEqual([]);
  });

  it('migration 0034 writes exactly PLAN_TIER_MODULES for each plan code', () => {
    const sql = readFileSync(
      join(__dirname, '../../database/migrations/0034_explicit_plan_modules.sql'),
      'utf8'
    );
    const written: Record<string, unknown> = {};
    for (const m of sql.matchAll(/'(\[[^']*\])'::jsonb[^;]*?"code" = '(\w+)'/g)) {
      written[m[2]] = JSON.parse(m[1]);
    }
    const expected = Object.fromEntries(TIERS.map((t) => [t, [...PLAN_TIER_MODULES[t]]]));
    expect(written).toEqual(expected);
  });
});
