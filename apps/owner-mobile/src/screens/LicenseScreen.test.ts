import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';

// No renderer in this repo: the screen is called as a plain function with hooks mocked.
const ui = vi.hoisted(() => ({
  now: null as Date | null,
  effects: [] as Array<() => unknown>,
}));
vi.mock('react', async (orig) => ({
  ...(await orig<typeof import('react')>()),
  useCallback: (f: unknown) => f,
  useMemo: (f: () => unknown) => f(),
  // The only state is the minute clock: setNow writes ui.now, the next render reads it.
  // Frozen after the first render like real state: only setNow can move it.
  useState: (i: unknown) => {
    ui.now ??= (i as () => Date)();
    return [
      ui.now,
      (v: Date) => {
        ui.now = v;
      },
    ];
  },
  useEffect: (f: () => unknown) => {
    ui.effects.push(f);
  },
}));
vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  ScrollView: 'ScrollView',
  RefreshControl: 'RefreshControl',
  StyleSheet: { create: (s: unknown) => s },
}));
vi.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
vi.mock('../stores/ThemeContext', () => ({
  useTheme: () => ({ theme: { colors: new Proxy({}, { get: () => '#000' }) } }),
}));
vi.mock('../components/BackToTop', () => ({
  useBackToTop: () => ({ scrollProps: {}, button: null }),
}));
vi.mock('../api/licenseApi', () => ({ licenseApi: {} }));
const resource = vi.fn();
vi.mock('../hooks/useResource', () => ({ useResource: () => resource() }));

import { LicenseScreen } from './LicenseScreen';
import { DataFreshnessBar } from '../components/DataFreshnessBar';
import { getLicenceLock, setLicenceLock } from '../licence/licenceLock';

type El = ReactElement<{ children?: unknown; [k: string]: unknown }>;
function walk(node: unknown, out: El[] = []): El[] {
  if (Array.isArray(node)) node.forEach((n) => walk(n, out));
  else if (node && typeof node === 'object' && 'props' in node) {
    out.push(node as El);
    walk((node as El).props.children, out);
  }
  return out;
}
// Fixed clock, noon in Belgrade: the last-day banner follows the Belgrade date, so a real clock
// would make these tests pass or fail by time of day.
const NOW = Date.parse('2026-12-20T11:00:00Z');
const day = (n: number) => new Date(NOW + n * 86_400_000).toISOString();
const show = (data: unknown) =>
  resource.mockReturnValue({
    data,
    loading: false,
    refreshing: false,
    error: null,
    offline: false,
    lastUpdatedAt: NOW,
    reload: vi.fn(),
    refresh: vi.fn(),
  });

/** Alerts a user would get: the screen's own, plus the lock banner the freshness bar adds. */
function alertCount(tree: El): number {
  const els = walk(tree);
  const own = els.filter((e) => e.props.accessibilityRole === 'alert').length;
  const bar = els.find((e) => e.type === DataFreshnessBar)!;
  return own + (bar.props.licenceBanner !== false && getLicenceLock() ? 1 : 0);
}
const texts = (tree: El) =>
  walk(tree)
    .flatMap((e) => (typeof e.props.children === 'string' ? [e.props.children] : []))
    .join('|');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  setLicenceLock(null);
  ui.now = null;
  ui.effects = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe('LicenseScreen, cached VALID that expires tomorrow', () => {
  it('passes res.offline to the view: warning and date stay, marked unconfirmed, not green', () => {
    resource.mockReturnValue({
      data: { state: 'VALID', currentPeriodEnd: day(0.5), modules: ['orders'], limits: {} },
      loading: false,
      refreshing: false,
      error: null,
      offline: true,
      lastUpdatedAt: NOW - 3_600_000,
      reload: vi.fn(),
      refresh: vi.fn(),
    });
    const t = texts(LicenseScreen() as El);
    expect(t).toContain('Licenca ističe sutra');
    expect(t).toContain('nije potvrđeno');
    expect(t).toMatch(/Važi do \d{2}\.\d{2}\.\d{4}\. \(nepotvrđeno\)/);
    expect(t).not.toContain('Licenca je aktivna|');
  });
});

describe('LicenseScreen, minute tick', () => {
  it('re-renders with a new time after one minute (warning moves from days to tomorrow)', () => {
    try {
      const t0 = Date.now();
      resource.mockReturnValue({
        data: {
          state: 'VALID',
          currentPeriodEnd: new Date(t0 + 86_400_000 + 30_000).toISOString(),
          modules: [],
          limits: {},
        },
        loading: false,
        refreshing: false,
        error: null,
        offline: false,
        lastUpdatedAt: t0,
        reload: vi.fn(),
        refresh: vi.fn(),
      });
      expect(texts(LicenseScreen() as El)).toContain('Licenca ističe za 2 dana');
      ui.effects.forEach((f) => f());
      vi.advanceTimersByTime(59_000);
      expect(texts(LicenseScreen() as El)).toContain('Licenca ističe za 2 dana');
      vi.advanceTimersByTime(1_000);
      expect(texts(LicenseScreen() as El)).toContain('Licenca ističe sutra');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('LicenseScreen', () => {
  it('shows exactly one alert after a 402 with an EXPIRED answer', () => {
    setLicenceLock('subscription_expired');
    show({ state: 'EXPIRED', currentPeriodEnd: day(-2), modules: [], limits: {} });
    expect(alertCount(LicenseScreen() as El)).toBe(1);
  });

  it('shows exactly one alert when locked but the cached answer has no banner of its own', () => {
    setLicenceLock('subscription_expired');
    show({ state: 'VALID', currentPeriodEnd: day(60), modules: [], limits: {} });
    expect(alertCount(LicenseScreen() as El)).toBe(1);
  });

  it('an unknown state shows no expiry date and no limits section', () => {
    show({ state: 'WEIRD', currentPeriodEnd: day(30), modules: [], limits: {} });
    const t = texts(LicenseScreen() as El);
    expect(t).toContain('Stanje licence trenutno nije poznato');
    expect(t).not.toContain('Važi do');
    expect(t).not.toContain('Nema definisanih ograničenja');
    expect(t).not.toContain('Ograničenja');
  });
});

describe('LicenseScreen, unknown state', () => {
  it('has no "Aktivni moduli" heading and no empty-modules line', () => {
    show({ state: 'WEIRD', currentPeriodEnd: day(30), modules: ['orders'], limits: {} });
    const t = texts(LicenseScreen() as El);
    expect(t).not.toContain('Aktivni moduli');
    expect(t).not.toContain('Nema aktivnih modula.');
  });

  it('a known state with no modules says so (control for the test above)', () => {
    show({ state: 'VALID', currentPeriodEnd: day(60), modules: [], limits: {} });
    const t = texts(LicenseScreen() as El);
    expect(t).toContain('Aktivni moduli');
    expect(t).toContain('Nema aktivnih modula.');
  });

  it('modules sent as a string do not crash the screen', () => {
    show({ state: 'VALID', currentPeriodEnd: day(60), modules: 'orders', limits: {} });
    expect(() => LicenseScreen()).not.toThrow();
  });
});

describe('LicenseScreen, unconfirmed state keeps cached modules but says so', () => {
  const labels = (tree: El) =>
    walk(tree)
      .flatMap((e) =>
        typeof e.props.accessibilityLabel === 'string' ? [e.props.accessibilityLabel] : []
      )
      .join('|');

  it('a cache older than 7 days shows the modules marked as unconfirmed, heading and a11y label', () => {
    resource.mockReturnValue({
      data: { state: 'VALID', currentPeriodEnd: day(60), modules: ['orders'], limits: {} },
      loading: false,
      refreshing: false,
      error: null,
      offline: true,
      lastUpdatedAt: NOW - 8 * 86_400_000,
      reload: vi.fn(),
      refresh: vi.fn(),
    });
    const tree = LicenseScreen() as El;
    expect(texts(tree)).toContain('Aktivni moduli (nepotvrđeno)');
    expect(texts(tree)).toContain('orders');
    expect(labels(tree)).toContain('Modul orders, aktivan (nepotvrđeno)');
  });

  it('a confirmed online answer has no unconfirmed mark anywhere', () => {
    show({ state: 'VALID', currentPeriodEnd: day(60), modules: ['orders'], limits: {} });
    const tree = LicenseScreen() as El;
    expect(texts(tree)).toContain('Aktivni moduli');
    expect(texts(tree)).not.toContain('nepotvrđeno');
    expect(labels(tree)).toContain('Modul orders, aktivan');
    expect(labels(tree)).not.toContain('nepotvrđeno');
  });
});
