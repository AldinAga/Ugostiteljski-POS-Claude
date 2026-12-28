import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { getLicenceLock, setLicenceLock, licenceLockMessage } from '../licence/licenceLock';
import { LicenceLockBanner } from './LicenceLockBanner';
import { DataFreshnessBar } from './DataFreshnessBar';

// No React renderer is installed in this repo (no react-test-renderer, no testing-library), so the
// components are called as plain functions with hooks mocked and the returned element tree is read.
vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  StyleSheet: { create: (s: unknown) => s },
}));
vi.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
vi.mock('../stores/ThemeContext', () => ({
  useTheme: () => ({
    theme: {
      colors: {
        surface: '#fff',
        warning: '#a60',
        text: '#000',
        textSecondary: '#333',
        error: '#c00',
        success: '#080',
      },
    },
  }),
}));
vi.mock('../licence/useLicenceLock', async () => {
  const lock = await import('../licence/licenceLock');
  return {
    useLicenceLock: () => lock.getLicenceLock(),
    useLicenceReason: () => lock.getLicenceReason(),
  };
});

type El = ReactElement<{ children?: unknown; [k: string]: unknown }>;

/** Every string in an element tree, in order. */
function texts(node: unknown): string[] {
  if (typeof node === 'string') return [node];
  if (Array.isArray(node)) return node.flatMap(texts);
  if (node && typeof node === 'object' && 'props' in node) {
    return texts((node as El).props.children);
  }
  return [];
}

beforeEach(() => setLicenceLock(null));

describe('LicenceLockBanner', () => {
  it('draws nothing while there is no lock', () => {
    expect(LicenceLockBanner()).toBeNull();
  });

  it.each(['subscription_expired', 'no_entitlement'] as const)(
    'draws an alert with the title, the body and the contact instruction for %s',
    (code) => {
      setLicenceLock(code);
      const el = LicenceLockBanner() as El;
      const { title, body } = licenceLockMessage(code);
      expect(el).not.toBeNull();
      expect(el.props.accessibilityRole).toBe('alert');
      expect(el.props.accessibilityLabel).toBe(`${title}. ${body}`);
      const shown = texts(el);
      expect(shown).toContain(title);
      expect(shown).toContain(body);
      expect(body).toMatch(/Obratite se podršci/);
    }
  );

  it.each([undefined, 'expired', 'unknown'] as const)(
    'no_entitlement says everything is locked, never that data stays visible (reason %s)',
    (reason) => {
      setLicenceLock('no_entitlement', reason);
      const shown = texts(LicenceLockBanner()).join(' ');
      expect(shown).toMatch(/zaključani i izmene i pregled podataka/);
      expect(shown).not.toMatch(/vidljivi|istekla/);
    }
  );

  it.each(['suspended', 'revoked', 'cancelled'] as const)(
    'the banner shows the %s text, not the generic locked text',
    async (reason) => {
      const { REASON_TEXTS } = await import('../licence/reasonTexts');
      setLicenceLock('licence_blocked', reason);
      const shown = texts(LicenceLockBanner());
      expect(shown).toContain(REASON_TEXTS[reason].title);
      expect(shown).not.toContain('Pristup je zaključan');
    }
  );

  it('has no button: a retry cannot lift a licence lock', () => {
    setLicenceLock('subscription_expired');
    expect(
      JSON.stringify(LicenceLockBanner(), (k, v) => (k === '_owner' ? undefined : v))
    ).not.toMatch(/onPress|Pressable|Button/);
  });
});

describe('DataFreshnessBar carries the banner only when asked (LicenseScreen); the navigator layout owns it elsewhere', () => {
  const bar = (licenceBanner?: boolean) =>
    DataFreshnessBar({ lastUpdatedAt: null, offline: false, now: 1000, licenceBanner }) as El;
  const kids = (el: El) =>
    (el.props.children as Array<El | null>).filter((c): c is El => c !== null);

  it('renders LicenceLockBanner as its first child only when licenceBanner is true', () => {
    expect(kids(bar()).some((c) => c.type === LicenceLockBanner)).toBe(false);
    expect(kids(bar(true))[0].type).toBe(LicenceLockBanner);
    expect(kids(bar(false)).some((c) => c.type === LicenceLockBanner)).toBe(false);
  });

  it('says LICENCA ZAKLJUČANA when locked with nothing cached', () => {
    setLicenceLock('no_entitlement');
    expect(getLicenceLock()).toBe('no_entitlement');
    expect(texts(bar())).toContain('LICENCA ZAKLJUČANA');
  });
});
