import { beforeEach, describe, expect, it, vi } from 'vitest';
import { licenceLockCode, licenceLockMessage, getLicenceLock, setLicenceLock } from './licenceLock';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyApiError } from '../api/apiErrors';

vi.mock('expo-secure-store', () => ({ getItemAsync: vi.fn() }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo-constants', () => ({ default: { expoConfig: { extra: {} } } }));

const httpErr = (status: number, data: unknown) => ({
  isAxiosError: true,
  response: { status, data },
});
const EXPIRED = httpErr(402, {
  statusCode: 402,
  message: 'Licenca je istekla ili suspendovana.',
  code: 'subscription_expired',
});
const NONE = httpErr(402, {
  statusCode: 402,
  message: 'Nema aktivne licence. Pretplata je obavezna.',
  code: 'no_entitlement',
});

beforeEach(() => setLicenceLock(null));

describe('licenceLockCode / classifyApiError', () => {
  it('reads the code from the real guard bodies', () => {
    expect(licenceLockCode(EXPIRED)).toBe('subscription_expired');
    expect(licenceLockCode(NONE)).toBe('no_entitlement');
    expect(classifyApiError(EXPIRED)).toBe('licence_locked');
  });
  it('does not mistake other refusals for a licence lock', () => {
    // The guard answers 402 only; a 403 carrying the code is not part of the wire contract.
    expect(licenceLockCode(httpErr(403, { code: 'no_entitlement' }))).toBeNull();
    expect(classifyApiError(httpErr(403, { code: 'no_entitlement' }))).not.toBe('licence_locked');
    expect(licenceLockCode(httpErr(402, { message: 'x' }))).toBeNull();
    expect(licenceLockCode(httpErr(403, { message: 'Missing permission: a.b' }))).toBeNull();
    expect(licenceLockCode(httpErr(500, { code: 'subscription_expired' }))).toBeNull();
    expect(licenceLockCode(null)).toBeNull();
  });
  it('speaks Serbian with diacritics and names who to contact', () => {
    const m = licenceLockMessage('subscription_expired');
    expect(m.title).toContain('istekla');
    expect(m.body).toMatch(/Obratite se podršci/);
    expect(licenceLockMessage('no_entitlement').title).toContain('nije aktivirana');
  });
});

describe('handleResponseError', { timeout: 30000 }, () => {
  it('records the lock on 402 and never signs out', async () => {
    const { handleResponseError } = await import('../api/client');
    const out = vi.fn();
    handleResponseError(EXPIRED, out);
    expect(getLicenceLock()).toBe('subscription_expired');
    expect(out).not.toHaveBeenCalled();
  });
  it('does not sign out on a 403, and a 403 sets no banner', async () => {
    const { handleResponseError } = await import('../api/client');
    const out = vi.fn();
    handleResponseError(httpErr(403, { message: 'Forbidden' }), out);
    expect(out).not.toHaveBeenCalled();
    expect(getLicenceLock()).toBeNull();
  });
  it('signs out on 401 only', async () => {
    const { handleResponseError } = await import('../api/client');
    const out = vi.fn();
    handleResponseError(httpErr(401, { message: 'Unauthorized' }), out);
    expect(out).toHaveBeenCalledTimes(1);
  });
});

describe('a lost connection is not an expired licence', { timeout: 30000 }, () => {
  const outages = [
    { isAxiosError: true, code: 'ERR_NETWORK', message: 'Network Error', request: {} },
    { isAxiosError: true, code: 'ECONNABORTED', message: 'timeout of 15000ms exceeded' },
    { isAxiosError: true, request: {} },
  ];
  it('sets no lock, does not sign out and leaves an existing lock as it was', async () => {
    const { handleResponseError } = await import('../api/client');
    for (const err of outages) {
      const out = vi.fn();
      handleResponseError(err, out);
      expect(getLicenceLock()).toBeNull();
      expect(out).not.toHaveBeenCalled();
      expect(licenceLockCode(err)).toBeNull();
      setLicenceLock('subscription_expired');
      handleResponseError(err, out);
      expect(getLicenceLock()).toBe('subscription_expired');
      setLicenceLock(null);
    }
  });
  it('a 5xx or a gateway page on /licence/status sets no lock either', async () => {
    const { handleResponseError, handleResponseSuccess } = await import('../api/client');
    handleResponseError(httpErr(503, { message: 'Service Unavailable' }), vi.fn());
    handleResponseSuccess({
      config: { url: '/licence/status', method: 'get' },
      data: '<html>gateway</html>',
    });
    expect(getLicenceLock()).toBeNull();
  });
});

describe('a real expiry locks writes and keeps reads on the cache', { timeout: 30000 }, () => {
  const NOW = Date.parse('2026-12-22T10:00:00Z');
  const status = (data: unknown) => ({ config: { url: '/licence/status', method: 'get' }, data });
  it('EXPIRED with its dates in the past sets the lock', async () => {
    const { handleResponseSuccess } = await import('../api/client');
    handleResponseSuccess(
      status({
        state: 'EXPIRED',
        currentPeriodEnd: '2026-11-01T00:00:00.000Z',
        graceUntil: '2026-11-08T00:00:00.000Z',
      }),
      NOW
    );
    expect(getLicenceLock()).toBe('subscription_expired');
  });
  it('EXPIRED with only a past period end (no grace date) sets the lock', async () => {
    const { handleResponseSuccess } = await import('../api/client');
    handleResponseSuccess(
      status({ state: 'EXPIRED', currentPeriodEnd: '2026-11-01T00:00:00.000Z', graceUntil: null }),
      NOW
    );
    expect(getLicenceLock()).toBe('subscription_expired');
  });
  it('EXPIRED without a date in the past proves nothing: no lock from the status alone', async () => {
    const { handleResponseSuccess } = await import('../api/client');
    for (const dates of [
      { currentPeriodEnd: null, graceUntil: null },
      { currentPeriodEnd: '2027-01-01T00:00:00.000Z', graceUntil: '2027-01-08T00:00:00.000Z' },
      { currentPeriodEnd: '2026-11-01T00:00:00.000Z', graceUntil: '2027-01-08T00:00:00.000Z' },
      { currentPeriodEnd: 'not a date', graceUntil: null },
    ]) {
      handleResponseSuccess(status({ state: 'EXPIRED', ...dates }), NOW);
      expect(getLicenceLock()).toBeNull();
    }
  });
  it('VALID or GRACE with past dates never locks; a stale answer from an old session never locks', async () => {
    const { handleResponseSuccess, stampSessionEpoch } = await import('../api/client');
    const { clearSessionData } = await import('../utils/sessionReset');
    const past = {
      currentPeriodEnd: '2026-11-01T00:00:00.000Z',
      graceUntil: '2026-11-08T00:00:00.000Z',
    };
    for (const state of ['VALID', 'GRACE']) {
      handleResponseSuccess(status({ state, ...past }), NOW);
      expect(getLicenceLock()).toBeNull();
    }
    const sent = stampSessionEpoch({ url: '/licence/status', method: 'get' });
    await clearSessionData();
    handleResponseSuccess({ config: sent, data: { state: 'EXPIRED', ...past } }, NOW);
    expect(getLicenceLock()).toBeNull();
  });
  it('the banner says reads stay and changes are locked, in Serbian', () => {
    const m = licenceLockMessage('subscription_expired');
    expect(m.body).toMatch(/Izmene su zaključane/);
    expect(m.body).toMatch(/Izveštaji .* ostaju vidljivi/);
  });
});

describe('licence lock is cleared and fenced by the client policy', { timeout: 30000 }, () => {
  it('a 401 clears an existing lock and signs out', async () => {
    const { handleResponseError } = await import('../api/client');
    setLicenceLock('no_entitlement');
    const out = vi.fn();
    handleResponseError(httpErr(401, { message: 'Unauthorized' }), out);
    expect(getLicenceLock()).toBeNull();
    expect(out).toHaveBeenCalledTimes(1);
  });
  it('a GET 2xx never clears the lock (reads can stay 200 while writes are refused)', async () => {
    const { handleResponseSuccess } = await import('../api/client');
    setLicenceLock('subscription_expired');
    handleResponseSuccess({ config: { url: '/owner/dashboard', method: 'get' }, data: {} });
    expect(getLicenceLock()).toBe('subscription_expired');
  });
  it('a 2xx on a mutation clears the lock; an /auth one does not', async () => {
    const { handleResponseSuccess } = await import('../api/client');
    setLicenceLock('subscription_expired');
    handleResponseSuccess({ config: { url: '/auth/login', method: 'post' } });
    expect(getLicenceLock()).toBe('subscription_expired');
    for (const method of ['post', 'put', 'patch', 'delete']) {
      setLicenceLock('subscription_expired');
      handleResponseSuccess({ config: { url: '/owner/x', method } });
      expect(getLicenceLock()).toBeNull();
    }
  });
  it('GET /licence/status is 200 even when EXPIRED: only VALID or GRACE clears the lock', async () => {
    const { handleResponseSuccess } = await import('../api/client');
    const status = (state: string) => ({
      config: { url: '/licence/status', method: 'get' },
      data: { state },
    });
    for (const state of ['EXPIRED', 'NONE', 'SOMETHING_NEW']) {
      setLicenceLock('subscription_expired');
      handleResponseSuccess(status(state));
      expect(getLicenceLock()).toBe('subscription_expired');
    }
    for (const state of ['VALID', 'GRACE']) {
      setLicenceLock('subscription_expired');
      handleResponseSuccess(status(state));
      expect(getLicenceLock()).toBeNull();
    }
    // A body that is not the contract never clears.
    setLicenceLock('subscription_expired');
    handleResponseSuccess({ config: { url: '/licence/status', method: 'get' }, data: null });
    expect(getLicenceLock()).toBe('subscription_expired');
  });
  it('a /licence/status VALID answer stamped before sign-out does not lift the new lock', async () => {
    const { handleResponseSuccess, stampSessionEpoch } = await import('../api/client');
    const { clearSessionData } = await import('../utils/sessionReset');
    const sent = stampSessionEpoch({ url: '/licence/status', method: 'get' });
    await clearSessionData();
    setLicenceLock('no_entitlement');
    handleResponseSuccess({ config: sent, data: { state: 'VALID' } });
    expect(getLicenceLock()).toBe('no_entitlement');
  });
  it('a late success from a request sent before sign-out does not clear the new lock', async () => {
    const { handleResponseSuccess, stampSessionEpoch } = await import('../api/client');
    const { clearSessionData } = await import('../utils/sessionReset');
    const sent = stampSessionEpoch({ url: '/owner/x', method: 'post' });
    await clearSessionData();
    setLicenceLock('no_entitlement');
    handleResponseSuccess({ config: sent });
    expect(getLicenceLock()).toBe('no_entitlement');
  });
  it('switching tenant fences late answers of the previous tenant (error and success)', async () => {
    const { handleResponseError, handleResponseSuccess, stampSessionEpoch } =
      await import('../api/client');
    const { createAuthFlow } = await import('../stores/authFlow');
    const flow = createAuthFlow({
      discover: async () => [
        { tenantId: 'a', tenantName: 'A' },
        { tenantId: 'b', tenantName: 'B' },
      ],
      login: async () => ({}) as never,
      persistSession: async () => {},
      startPushRegistration: () => {},
      unregisterPush: async () => {},
      clearSession: async () => {},
    });
    await flow.login('x@y.rs', 'pw');
    const slowA = stampSessionEpoch({ url: '/owner/dashboard', method: 'post' });
    await flow.loginToTenant('b');
    // Tenant A answers 402 late: tenant B must not get a banner.
    handleResponseError({ ...EXPIRED, config: slowA }, null);
    expect(getLicenceLock()).toBeNull();
    // Tenant B is locked; a late 2xx mutation of A must not lift it.
    setLicenceLock('subscription_expired');
    handleResponseSuccess({ config: slowA });
    expect(getLicenceLock()).toBe('subscription_expired');
  });
  it('a late 402 from a request sent before sign-out does not set the banner', async () => {
    const { handleResponseError, stampSessionEpoch } = await import('../api/client');
    const { clearSessionData } = await import('../utils/sessionReset');
    const sent = stampSessionEpoch({ url: '/owner/dashboard' });
    await clearSessionData();
    handleResponseError({ ...EXPIRED, config: sent }, null);
    expect(getLicenceLock()).toBeNull();
    // A request sent after the sign-out is still honoured.
    handleResponseError({ ...EXPIRED, config: stampSessionEpoch({ url: '/x' }) }, null);
    expect(getLicenceLock()).toBe('subscription_expired');
  });
});

// No renderer in this harness: pin the source so one lock cannot show two banners (the e2e spec counts exactly 1).
describe('one licence banner per screen (source guard)', () => {
  const read = (f: string) => readFileSync(join(__dirname, '..', f), 'utf8');
  it.each(['screens/ReportsScreen.tsx', 'screens/CogsMarginScreen.tsx'])(
    '%s: the ErrorState below the freshness bar does not repeat the banner',
    (f) => {
      expect(read(f)).toMatch(
        /<ErrorState\s+message=\{report\.error\}[^]{0,80}licenceBanner=\{false\}/
      );
    }
  );
  // ErrorState opts out of the banner, so the screen-level bar must sit above it, outside any branch.
  it.each(['screens/ReportsScreen.tsx', 'screens/CogsMarginScreen.tsx'])(
    '%s: the screen-level DataFreshnessBar (with the banner) is always rendered above the ErrorState',
    (f) => {
      expect(read(f)).toMatch(
        /\n {6}<DataFreshnessBar lastUpdatedAt=\{report\.lastUpdatedAt\} offline=\{report\.offline\} \/>\n\n {6}\{report\.loading/
      );
    }
  );
  it.each([
    ['screens/DashboardScreen.tsx', 2],
    ['screens/CashSessionDetailScreen.tsx', 1],
  ])('%s: secondary freshness bars (%i) do not repeat the banner', (f, n) => {
    expect(read(f).match(/licenceBanner=\{false\}/g)).toHaveLength(n);
  });
});
