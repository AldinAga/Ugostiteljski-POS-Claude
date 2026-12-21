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
    expect(classifyApiError(httpErr(403, { code: 'no_entitlement' }))).toBe('licence_locked');
  });
  it('does not mistake other refusals for a licence lock', () => {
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
  it('does not sign out on a 403 either', async () => {
    const { handleResponseError } = await import('../api/client');
    const out = vi.fn();
    handleResponseError(httpErr(403, { code: 'no_entitlement' }), out);
    handleResponseError(httpErr(403, { message: 'Forbidden' }), out);
    expect(out).not.toHaveBeenCalled();
    expect(getLicenceLock()).toBe('no_entitlement');
  });
  it('signs out on 401 only', async () => {
    const { handleResponseError } = await import('../api/client');
    const out = vi.fn();
    handleResponseError(httpErr(401, { message: 'Unauthorized' }), out);
    expect(out).toHaveBeenCalledTimes(1);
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
  it('a successful business response clears the lock, an /auth one does not', async () => {
    const { handleResponseSuccess } = await import('../api/client');
    setLicenceLock('subscription_expired');
    handleResponseSuccess({ config: { url: '/auth/me' } });
    expect(getLicenceLock()).toBe('subscription_expired');
    handleResponseSuccess({ config: { url: '/owner/dashboard' } });
    expect(getLicenceLock()).toBeNull();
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
  it.each([
    ['screens/DashboardScreen.tsx', 2],
    ['screens/CashSessionDetailScreen.tsx', 1],
  ])('%s: secondary freshness bars (%i) do not repeat the banner', (f, n) => {
    expect(read(f).match(/licenceBanner=\{false\}/g)).toHaveLength(n);
  });
});
