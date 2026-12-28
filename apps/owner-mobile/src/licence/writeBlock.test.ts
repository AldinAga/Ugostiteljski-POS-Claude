import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import {
  setLicenceLock,
  licenceLockMessage,
  licenceWriteBlock,
  type LicenceLockCode,
} from './licenceLock';
import type { NotificationRule } from '../api/notificationsApi';
import { PREF_DEFS, setPref, type PrefDeps } from '../notifications/rulePrefs';
import { AckAction } from '../components/AckAction';
import { PrefLockReason, PrefSaveThreshold, PrefSwitch } from '../notifications/PrefControls';

// No React renderer: components are called as plain functions with hooks mocked (as LicenceLockBanner.test).
vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  Switch: 'Switch',
  Pressable: 'Pressable',
  TouchableOpacity: 'TouchableOpacity',
  ActivityIndicator: 'ActivityIndicator',
  StyleSheet: { create: (s: unknown) => s },
}));
vi.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
vi.mock('../stores/ThemeContext', () => ({
  useTheme: () => ({
    theme: { colors: { accentText: '#00f', primary: '#00f', textSecondary: '#333' } },
  }),
}));
vi.mock('./useLicenceLock', async () => {
  const lock = await import('./licenceLock');
  return {
    useWriteBlock: () => lock.licenceWriteBlock(lock.getLicenceLock(), lock.getLicenceReason()),
  };
});

type El = ReactElement<{ children?: unknown; [k: string]: unknown }>;
function find(node: unknown, type: string): El | null {
  if (Array.isArray(node)) {
    for (const n of node) {
      const f = find(n, type);
      if (f) return f;
    }
    return null;
  }
  if (node && typeof node === 'object' && 'props' in node) {
    const el = node as El;
    if (el.type === type) return el;
    return find(el.props.children, type);
  }
  return null;
}
function texts(node: unknown): string[] {
  if (typeof node === 'string') return [node];
  if (Array.isArray(node)) return node.flatMap(texts);
  if (node && typeof node === 'object' && 'props' in node)
    return texts((node as El).props.children);
  return [];
}

const LOCKS: Array<[string, LicenceLockCode]> = [
  ['expired', 'subscription_expired'],
  ['suspended', 'licence_blocked'],
];
const noop = () => undefined;

beforeEach(() => setLicenceLock(null));
afterEach(() => setLicenceLock(null));

describe('licenceWriteBlock', () => {
  it('is null without a lock and carries the banner text with one', () => {
    expect(licenceWriteBlock(null)).toBeNull();
    const b = licenceWriteBlock('subscription_expired', 'expired')!;
    const m = licenceLockMessage('subscription_expired', 'expired');
    expect(b.text).toBe(`${m.title}. ${m.body}`);
  });
});

describe.each(LOCKS)('%s lock', (reason, code) => {
  const text = () => licenceWriteBlock(code, reason === 'expired' ? 'expired' : 'suspended')!.text;
  beforeEach(() => setLicenceLock(code, reason === 'expired' ? 'expired' : 'suspended'));

  it('AckAction is disabled for accessibility, with the reason shown', () => {
    const el = AckAction({ title: 'T', busy: false, onPress: noop }) as El;
    const btn = find(el, 'TouchableOpacity')!;
    expect(btn.props.disabled).toBe(true);
    expect((btn.props.accessibilityState as { disabled: boolean }).disabled).toBe(true);
    expect(texts(el)).toContain(text());
  });

  it('PrefSwitch, PrefSaveThreshold are disabled and PrefLockReason shows the text', () => {
    const sw = PrefSwitch({ label: 'L', on: false, busy: false, onToggle: noop }) as El;
    expect(sw.props.disabled).toBe(true);
    expect((sw.props.accessibilityState as { disabled: boolean }).disabled).toBe(true);
    const save = PrefSaveThreshold({ busy: false, onPress: noop }) as El;
    expect(save.props.disabled).toBe(true);
    expect((save.props.accessibilityState as { disabled: boolean }).disabled).toBe(true);
    expect(texts(PrefLockReason())).toContain(text());
  });

  it('setPref sends no request and reports failure, never success', async () => {
    const updateRule = vi.fn();
    const getPermission = vi.fn();
    const deps = {
      pushStatus: { state: 'registered' },
      getPermission,
      updateRule,
    } as unknown as PrefDeps;
    const rule = {
      id: 'r',
      eventType: 'x',
      name: 'n',
      enabled: false,
      isLocked: false,
      channels: ['in_app'],
      conditions: {},
    } as NotificationRule;
    const res = await setPref(deps, PREF_DEFS[2], rule, true);
    expect(res).toEqual({ ok: false, reason: text() });
    expect(updateRule).not.toHaveBeenCalled();
    expect(getPermission).not.toHaveBeenCalled();
  });
});

describe('active licence', () => {
  it('controls are enabled and show no reason', () => {
    const btn = find(AckAction({ title: 'T', busy: false, onPress: noop }), 'TouchableOpacity')!;
    expect(btn.props.disabled).toBe(false);
    expect(
      (PrefSwitch({ label: 'L', on: false, busy: false, onToggle: noop }) as El).props.disabled
    ).toBe(false);
    expect((PrefSaveThreshold({ busy: false, onPress: noop }) as El).props.disabled).toBe(false);
    expect(PrefLockReason()).toBeNull();
  });

  it('setPref still calls updateRule', async () => {
    const updateRule = vi.fn().mockResolvedValue({ id: 'r' });
    const deps = {
      pushStatus: { state: 'registered' },
      getPermission: async () => 'granted',
      updateRule,
    } as unknown as PrefDeps;
    const rule = {
      id: 'r',
      eventType: 'x',
      name: 'n',
      enabled: false,
      isLocked: false,
      channels: ['in_app'],
      conditions: {},
    } as NotificationRule;
    expect((await setPref(deps, PREF_DEFS[2], rule, true)).ok).toBe(true);
    expect(updateRule).toHaveBeenCalledTimes(1);
  });
});
