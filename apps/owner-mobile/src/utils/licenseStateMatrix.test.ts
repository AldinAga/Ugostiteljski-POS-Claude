import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildLicenseView, toneColorKey, type LicenseStatus } from './license';
import { REASON_TEXTS, type LicenceReason } from '../licence/reasonTexts';
import {
  getLicenceLock,
  getLicenceReason,
  licenceLockMessage,
  licenceLockMode,
  setLicenceLock,
} from '../licence/licenceLock';

vi.mock('expo-secure-store', () => ({ getItemAsync: vi.fn() }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo-constants', () => ({ default: { expoConfig: { extra: {} } } }));

/**
 * State x reason x context matrix for the "Licenca i pretplata" view. Rule: expired (reason
 * expired) = reading works, changes locked; everything else = everything locked; a cached or
 * clock-doubtful answer is never green and is marked "nepotvrđeno".
 */
const NOW = new Date('2026-12-20T10:00:00Z');
const DAY = 86_400_000;
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

const CONTEXTS = {
  'online fresh': { offline: false, fetchedAt: NOW.getTime() - 60_000 },
  'offline cache (1 h old)': { offline: true, fetchedAt: NOW.getTime() - 3_600_000 },
  'phone clock behind the fetch': { offline: false, fetchedAt: NOW.getTime() + 3_600_000 },
} as const;
const ctxNames = Object.keys(CONTEXTS) as Array<keyof typeof CONTEXTS>;

const status = (over: Partial<LicenseStatus>): LicenseStatus => ({
  state: 'VALID',
  currentPeriodEnd: at(60 * DAY),
  graceUntil: null,
  modules: ['orders'],
  limits: { locations: 3 },
  ...over,
});

describe('EXPIRED x reason x context shows the reason, never a green or "nepotvrđeno" state', () => {
  const GENERIC = 'Licenca nije aktivna';
  const reasons: Array<[unknown, string, string]> = [
    ['expired', REASON_TEXTS.expired.title, REASON_TEXTS.expired.body],
    ['suspended', REASON_TEXTS.suspended.title, REASON_TEXTS.suspended.body],
    ['revoked', REASON_TEXTS.revoked.title, REASON_TEXTS.revoked.body],
    ['cancelled', REASON_TEXTS.cancelled.title, REASON_TEXTS.cancelled.body],
    [' Suspended ', REASON_TEXTS.suspended.title, REASON_TEXTS.suspended.body],
    ['unknown', GENERIC, 'Rad je ograničen. Obratite se vlasniku licence.'],
    [undefined, GENERIC, 'Rad je ograničen. Obratite se vlasniku licence.'],
    ['new_value', GENERIC, 'Rad je ograničen. Obratite se vlasniku licence.'],
    [42, GENERIC, 'Rad je ograničen. Obratite se vlasniku licence.'],
  ];
  for (const ctx of ctxNames) {
    it.each(reasons)(`${ctx}: reason %j`, (reason, title, message) => {
      const v = buildLicenseView(
        status({ state: 'EXPIRED', reason, currentPeriodEnd: at(-2 * DAY) }),
        NOW,
        CONTEXTS[ctx]
      );
      expect(v.banner).toEqual({ tone: 'expired', title, message });
      expect(v.statusLabel).toBe(title);
      expect(toneColorKey(v.banner!.tone)).toBe('error');
      expect(v.active).toBe(false);
      expect(v.unconfirmed).toBe(false);
      expect(v.statusLabel).not.toContain('nepotvrđeno');
      expect(v.modules).toEqual([]);
      expect(v.showLimits).toBe(false);
    });
  }

  it('only "expired" may say istekla; suspended, revoked and cancelled never do', () => {
    for (const r of ['suspended', 'revoked', 'cancelled']) {
      const v = buildLicenseView(status({ state: 'EXPIRED', reason: r }), NOW);
      expect(v.banner!.title.toLowerCase()).not.toContain('istekla');
      expect(v.statusLabel.toLowerCase()).not.toContain('istekla');
    }
  });

  it('a reason on a non-EXPIRED state is ignored', () => {
    const v = buildLicenseView(status({ reason: 'suspended' }), NOW, CONTEXTS['online fresh']);
    expect(v.active).toBe(true);
    expect(v.statusLabel).toBe('Licenca je aktivna');
    expect(v.banner).toBeNull();
  });
});

describe('NONE x context', () => {
  it.each(ctxNames)('%s: "Nema licence", danger, not active, reason ignored', (ctx) => {
    const v = buildLicenseView(
      status({ state: 'NONE', reason: 'suspended', currentPeriodEnd: null, modules: [] }),
      NOW,
      CONTEXTS[ctx]
    );
    // NONE is also "cancelled" (no reason sent), so the text is neutral and the same as the lock banner's.
    expect(v.statusLabel).toBe('Licenca nije aktivna');
    expect(v.banner?.title).toBe('Licenca nije aktivna');
    expect(v.banner?.message).toBe(licenceLockMessage('no_entitlement').body);
    expect(v.banner?.message).not.toMatch(/nije aktivirana/);
    expect(v.banner?.tone).toBe('expired');
    expect(toneColorKey('expired')).toBe('error');
    expect(v.active).toBe(false);
    expect(v.unconfirmed).toBe(false);
    expect(v.modules).toEqual([]);
  });
});

describe('VALID x context: cached is never green', () => {
  it('online fresh: active, green label, no banner, no unconfirmed mark', () => {
    const v = buildLicenseView(status({}), NOW, CONTEXTS['online fresh']);
    expect(v).toMatchObject({
      active: true,
      unconfirmed: false,
      statusLabel: 'Licenca je aktivna',
      banner: null,
    });
  });
  it('offline cache: not active, label says nepotvrđeno and how old', () => {
    const v = buildLicenseView(status({}), NOW, CONTEXTS['offline cache (1 h old)']);
    expect(v.active).toBe(false);
    expect(v.unconfirmed).toBe(true);
    expect(v.statusLabel).toBe('Licenca je aktivna (poslednja provera danas, nije potvrđeno)');
    expect(v.expiryText).toBe('Važi do 18.02.2027. (nepotvrđeno)');
  });
  it('phone clock behind the fetch: not active, cannot be confirmed', () => {
    const v = buildLicenseView(status({}), NOW, CONTEXTS['phone clock behind the fetch']);
    expect(v.active).toBe(false);
    expect(v.unconfirmed).toBe(true);
    expect(v.statusLabel).toBe('Stanje se ne može potvrditi');
  });
  it('online but cached longer than 7 days: not active', () => {
    const v = buildLicenseView(status({}), NOW, {
      offline: false,
      fetchedAt: NOW.getTime() - 8 * DAY,
    });
    expect(v.active).toBe(false);
    expect(v.unconfirmed).toBe(true);
  });
});

describe('GRACE x context and the days === 0 boundary', () => {
  const grace = (graceUntil: string) => status({ state: 'GRACE', graceUntil });
  it('online fresh: warning-level banner (danger tone), not active, not unconfirmed', () => {
    const v = buildLicenseView(grace(at(3 * DAY)), NOW, CONTEXTS['online fresh']);
    expect(v.statusLabel).toBe('Prelazni rok');
    expect(v.banner?.title).toBe('Prelazni rok');
    expect(v.banner?.tone).toBe('critical');
    expect(toneColorKey('critical')).toBe('error');
    expect(v.active).toBe(false);
    expect(v.unconfirmed).toBe(false);
  });
  it('offline cache within the window: still Prelazni rok, never active', () => {
    const v = buildLicenseView(grace(at(3 * DAY)), NOW, CONTEXTS['offline cache (1 h old)']);
    expect(v.statusLabel).toBe('Prelazni rok');
    expect(v.active).toBe(false);
  });
  it('phone clock behind the fetch: unconfirmed, no banner', () => {
    const v = buildLicenseView(grace(at(3 * DAY)), NOW, CONTEXTS['phone clock behind the fetch']);
    expect(v.unconfirmed).toBe(true);
    expect(v.statusLabel).toBe('Stanje se ne može potvrditi');
    expect(v.banner).toBeNull();
  });
  it('grace ending exactly now (days === 0), seen by the server, is expired', () => {
    const v = buildLicenseView(grace(NOW.toISOString()), NOW, {
      offline: true,
      fetchedAt: NOW.getTime() - 3_600_000,
    });
    expect(v.statusLabel).toBe('Licenca je istekla');
    expect(v.banner?.tone).toBe('expired');
    expect(v.active).toBe(false);
    expect(v.unconfirmed).toBe(false);
  });
  it('grace ending 1 ms from now (days === 1) is still the grace period', () => {
    const v = buildLicenseView(grace(at(1)), NOW, {
      offline: true,
      fetchedAt: NOW.getTime() - 3_600_000,
    });
    expect(v.statusLabel).toBe('Prelazni rok');
  });
});

describe('unknown state', () => {
  it.each(ctxNames)('%s: not known, not active, no modules', (ctx) => {
    const v = buildLicenseView(status({ state: 'WEIRD' as never }), NOW, CONTEXTS[ctx]);
    expect(v.known).toBe(false);
    expect(v.active).toBe(false);
    expect(v.statusLabel).toBe('Stanje licence trenutno nije poznato');
    expect(v.banner).toBeNull();
    expect(v.modules).toEqual([]);
  });
});

describe('the reason of a /licence/status answer reaches the lock banner and the view alike', () => {
  beforeEach(() => setLicenceLock(null));

  it.each(['expired', 'suspended', 'revoked', 'cancelled'] as const)(
    'EXPIRED + %s: same title in the lock banner and in the licence view; lock mode follows the rule',
    async (reason: LicenceReason) => {
      const { handleResponseSuccess } = await import('../api/client');
      const body = status({ state: 'EXPIRED', reason });
      handleResponseSuccess({ config: { url: '/licence/status', method: 'get' }, data: body });
      expect(getLicenceReason()).toBe(reason);
      expect(licenceLockMode(getLicenceLock()!)).toBe(reason === 'expired' ? 'read_only' : 'full');
      const banner = licenceLockMessage(getLicenceLock()!, getLicenceReason());
      expect(banner.title).toBe(buildLicenseView(body, NOW).banner!.title);
    },
    30000
  );
});
