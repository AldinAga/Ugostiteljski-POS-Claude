import { describe, it, expect, vi } from 'vitest';
import type { NotificationRule } from '../api/notificationsApi';
import {
  PREF_DEFS,
  parseRsdToMinor,
  formatMinorAsRsd,
  readThresholdMinor,
  setPref,
  loadErrorText,
  pushBlockedReason,
  type PrefDeps,
} from './rulePrefs';

const void_ = PREF_DEFS.find((d) => d.key === 'voidAboveThreshold')!;
const daily = PREF_DEFS.find((d) => d.key === 'dailySummary')!;

function rule(over: Partial<NotificationRule> = {}): NotificationRule {
  return {
    id: 'r1',
    eventType: 'payment.voided',
    name: 'Storno',
    enabled: false,
    isLocked: false,
    channels: ['in_app'],
    conditions: {},
    ...over,
  };
}

function deps(over: Partial<PrefDeps> = {}): PrefDeps & { updateRule: ReturnType<typeof vi.fn> } {
  return {
    pushStatus: { state: 'registered' },
    getPermission: vi.fn().mockResolvedValue('granted'),
    updateRule: vi.fn().mockImplementation(async (_id, body) => rule({ ...body })),
    ...over,
  } as PrefDeps & { updateRule: ReturnType<typeof vi.fn> };
}

describe('parseRsdToMinor', () => {
  it('converts whole RSD to integer minor units', () => {
    expect(parseRsdToMinor('3200')).toBe(320000);
    expect(parseRsdToMinor('3.200')).toBe(320000);
    expect(parseRsdToMinor(' 1 500 ')).toBe(150000);
  });
  it('refuses decimals, zero and junk instead of producing a float', () => {
    for (const bad of ['12,5', '12.50x', '0', '', 'abc', '-5', '0,1']) {
      expect(parseRsdToMinor(bad)).toBeNull();
    }
  });
});

describe('formatMinorAsRsd', () => {
  it('shows whole amounts without decimals', () => {
    expect(formatMinorAsRsd(320000)).toBe('3200');
    expect(formatMinorAsRsd(320005)).toBe('3200,05');
  });
});

describe('readThresholdMinor', () => {
  it('reads an integer value for the field and ignores floats', () => {
    expect(
      readThresholdMinor(rule({ conditions: { field: 'amountMinor', value: 5000 } }), 'amountMinor')
    ).toBe(5000);
    expect(
      readThresholdMinor(rule({ conditions: { field: 'amountMinor', value: 50.5 } }), 'amountMinor')
    ).toBeNull();
    expect(readThresholdMinor(rule(), 'amountMinor')).toBeNull();
  });
});

describe('setPref enabling', () => {
  it('sends an integer-minor threshold condition and adds the push channel', async () => {
    const d = deps();
    const res = await setPref(d, void_, rule(), true, 320000);
    expect(res.ok).toBe(true);
    expect(d.updateRule).toHaveBeenCalledWith('r1', {
      enabled: true,
      channels: ['in_app', 'push'],
      conditions: { field: 'amountMinor', op: 'gte', value: 320000 },
    });
  });

  it('refuses a float or missing threshold and never calls the server', async () => {
    for (const bad of [undefined, 12.5, 0, -100, NaN]) {
      const d = deps();
      const res = await setPref(d, void_, rule(), true, bad as number | undefined);
      expect(res.ok).toBe(false);
      expect(d.updateRule).not.toHaveBeenCalled();
    }
  });

  it('refuses when the OS permission is not granted, even if registration looked fine', async () => {
    const d = deps({ getPermission: vi.fn().mockResolvedValue('denied') });
    const res = await setPref(d, daily, rule({ eventType: 'sales.daily_summary' }), true);
    expect(res).toEqual({ ok: false, reason: expect.stringContaining('Dozvola') });
    expect(d.updateRule).not.toHaveBeenCalled();
  });

  it('permission_needed is not reported as "still in progress"', () => {
    expect(pushBlockedReason({ state: 'permission_needed' })).toMatch(/Dozvola/);
  });

  it.each([
    [null],
    [{ state: 'denied' }],
    [{ state: 'permission_needed' }],
    [{ state: 'not_entitled' }],
    [{ state: 'unavailable', reason: 'samo na telefonu' }],
    [{ state: 'error', reason: 'nema internet konekcije' }],
  ] as const)('refuses with a reason when push is not registered (%j)', async (status) => {
    const d = deps({ pushStatus: status as never });
    const res = await setPref(d, daily, rule(), true);
    expect(res.ok).toBe(false);
    expect(pushBlockedReason(status as never)).toBeTruthy();
    expect(d.updateRule).not.toHaveBeenCalled();
  });

  it('reports a missing server rule honestly', async () => {
    const res = await setPref(deps(), daily, undefined, true);
    expect(res.ok).toBe(false);
  });

  it('turns a server rejection into a failure, not a success', async () => {
    const d = deps({ updateRule: vi.fn().mockRejectedValue(new Error('Pravilo je zaključano')) });
    const res = await setPref(d, daily, rule(), true);
    expect(res).toEqual({ ok: false, reason: 'Pravilo je zaključano' });
  });
});

describe('setPref under a licence lock (matrica akcija po stanju)', () => {
  const refusal = (data: Record<string, unknown>) =>
    Object.assign(new Error('Request failed with status code 402'), {
      response: { status: 402, data: { statusCode: 402, message: 'x', ...data } },
    });
  const cases: Array<[string, Record<string, unknown>, string]> = [
    [
      'expired (read_only)',
      { code: 'subscription_expired', reason: 'expired' },
      'Licenca je istekla',
    ],
    ['suspended', { code: 'licence_blocked', reason: 'suspended' }, 'Licenca je suspendovana'],
    ['revoked', { code: 'licence_blocked', reason: 'revoked' }, 'Licenca je opozvana'],
    ['cancelled', { code: 'licence_blocked', reason: 'cancelled' }, 'Pretplata je otkazana'],
    ['NONE', { code: 'no_entitlement' }, 'Licenca nije aktivna'],
  ];
  it.each(cases)('%s: saving says why and who to ask, no raw error', async (_n, data, title) => {
    const d = deps({ updateRule: vi.fn().mockRejectedValue(refusal(data)) });
    const res = await setPref(d, daily, rule(), false);
    expect(res.ok).toBe(false);
    const reason = (res as { reason: string }).reason;
    expect(reason).toContain(title);
    expect(reason).toContain('Obratite se podršci');
    expect(reason).not.toMatch(/status code|402/);
  });
});

describe('setPref disabling', () => {
  it('works even when push is not registered and sends only enabled:false', async () => {
    const d = deps({ pushStatus: { state: 'denied' } });
    const res = await setPref(d, void_, rule({ enabled: true }), false);
    expect(res.ok).toBe(true);
    expect(d.updateRule).toHaveBeenCalledWith('r1', { enabled: false });
  });
});

describe('loadErrorText (GET notification-rules pod licencnom bravom)', () => {
  const refusal = (data: Record<string, unknown>) =>
    Object.assign(new Error('Request failed with status code 402'), {
      response: { status: 402, data: { statusCode: 402, message: 'x', ...data } },
    });
  it.each([
    ['expired', { code: 'subscription_expired', reason: 'expired' }, 'Licenca je istekla'],
    ['suspended', { code: 'licence_blocked', reason: 'suspended' }, 'Licenca je suspendovana'],
    ['NONE', { code: 'no_entitlement' }, 'Licenca nije aktivna'],
  ])('%s: says why, never the raw axios text', (_n, data, title) => {
    const text = loadErrorText(refusal(data));
    expect(text).toContain(title);
    expect(text).not.toMatch(/status code|402/);
  });
  it('keeps the server message for a real outage and a fallback for non-errors', () => {
    expect(loadErrorText(new Error('Network Error'))).toBe('Network Error');
    expect(loadErrorText(undefined)).toBe('Učitavanje podešavanja nije uspelo.');
  });
});
