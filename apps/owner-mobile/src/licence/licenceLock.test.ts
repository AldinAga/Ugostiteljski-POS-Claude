import { beforeEach, describe, expect, it, vi } from 'vitest';
import { licenceLockCode, licenceLockMessage, getLicenceLock, setLicenceLock } from './licenceLock';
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
