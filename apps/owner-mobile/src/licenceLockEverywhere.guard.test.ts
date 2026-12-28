import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { licenceLockMessage, type LicenceLockCode } from './licence/licenceLock';
import { REASON_TEXTS, NO_LICENCE_TEXT } from './licence/reasonTexts';

const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/** Screens with no session: no licence, so no reason to show. */
const SESSIONLESS = ['LoginScreen', 'ForgotPasswordScreen', 'TenantPickerScreen'];
/** Exempt from the navigator layout; must show the reason itself in every state. */
const SELF_COVERED: Record<string, string> = { License: 'LicenseScreen' };

const stack = strip(read('navigation/MainNavigator.tsx'));
const tabs = strip(read('navigation/MainTabNavigator.tsx'));

/** route name -> screen component, read from <X.Screen name=".." component={..} />. */
function routes(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of src.matchAll(/<\w+\.Screen\s+name="(\w+)"\s+component=\{(\w+)\}/g))
    out[m[1]] = m[2];
  return out;
}
const all = { ...routes(stack), ...routes(tabs) };
const file = (component: string) => strip(read(`screens/${component}.tsx`));

describe('every signed-in screen shows the licence reason exactly once', () => {
  it('finds the signed-in routes', () => {
    expect(Object.keys(all).length).toBeGreaterThanOrEqual(12);
  });

  it('every screen file is either sessionless or reachable from a navigator', () => {
    const onDisk = readdirSync(join(__dirname, 'screens'))
      .filter((f) => /Screen\.tsx$/.test(f))
      .map((f) => f.replace('.tsx', ''));
    const covered = new Set([...Object.values(all), ...SESSIONLESS]);
    expect(onDisk.filter((c) => !covered.has(c))).toEqual([]);
  });

  it('both navigators mount LicenceLockLayout through screenLayout', () => {
    for (const src of [stack, tabs]) {
      expect(src).toMatch(/screenLayout=\{/);
      expect(src).toMatch(/<LicenceLockLayout\b/);
    }
  });

  it('the stack layout skips only Tabs (own layout) and the self-covered screens', () => {
    const skip = stack.match(/screenLayout=\{[\s\S]*?\? \(/)?.[0] ?? '';
    const names = [...skip.matchAll(/route\.name === '(\w+)'/g)].map((m) => m[1]).sort();
    expect(names).toEqual(['License', 'Tabs']);
  });

  it('the tab layout has no route exemption', () => {
    const layout = tabs.match(/screenLayout=\{[\s\S]*?\n {6}\)\}/)?.[0] ?? '';
    expect(layout).not.toMatch(/route\.name/);
  });

  it.each(Object.entries(all).filter(([r]) => r !== 'Tabs' && !(r in SELF_COVERED)))(
    '%s (%s) relies on the layout and never renders a second banner',
    (_route, component) => {
      const src = file(component);
      expect(src).not.toMatch(/<LicenceLockBanner\b/);
      expect(src).not.toMatch(/licenceBanner/);
    }
  );

  it.each(Object.entries(SELF_COVERED))(
    '%s covers loading, error and loaded states itself',
    (_route, component) => {
      const src = file(component);
      expect(src).toMatch(/<LicenceLockBanner \/>\s*<LoadingState/);
      expect(src).toMatch(/<ErrorState[\s\S]*?licenceBanner\b/);
      expect(src).toMatch(/<DataFreshnessBar[\s\S]*?licenceBanner=\{!view\?\.banner\}/);
    }
  );

  it('the shared pieces default to no banner, so a section bar can never double it', () => {
    expect(strip(read('components/DataFreshnessBar.tsx'))).toMatch(/licenceBanner = false/);
    expect(strip(read('components/ScreenState.tsx'))).toMatch(/licenceBanner = false/);
  });

  it('the layout renders the one banner component', () => {
    expect(strip(read('components/LicenceLockLayout.tsx'))).toMatch(/<LicenceLockBanner \/>/);
  });
});

describe('the banner text comes from licenceLockMessage (reason state)', () => {
  it('the banner reads its text only from licenceLockMessage', () => {
    const src = strip(read('components/LicenceLockBanner.tsx'));
    expect(src).toMatch(/licenceLockMessage\(code, reason\)/);
    expect(src).toMatch(/useLicenceLock\(\)/);
  });

  const cases: Array<[string, LicenceLockCode, Parameters<typeof licenceLockMessage>[1], unknown]> =
    [
      ['expired', 'subscription_expired', 'expired', REASON_TEXTS.expired],
      ['suspended', 'licence_blocked', 'suspended', REASON_TEXTS.suspended],
      ['revoked', 'licence_blocked', 'revoked', REASON_TEXTS.revoked],
      ['cancelled', 'licence_blocked', 'cancelled', REASON_TEXTS.cancelled],
      ['NONE', 'no_entitlement', undefined, NO_LICENCE_TEXT],
    ];
  it.each(cases)('%s gives its own text', (_n, code, reason, expected) => {
    expect(licenceLockMessage(code, reason)).toEqual(expected);
  });

  it('the five states have five different titles', () => {
    const titles = cases.map(([, c, r]) => licenceLockMessage(c, r).title);
    expect(new Set(titles).size).toBe(5);
  });
});
