import { describe, expect, it } from 'vitest';
import { userFacingErrorText } from './apiErrors';
import { registerPush, type PushDeps } from '../push/pushRegistration';

const FB = 'Nešto nije uspelo.';
const http = (
  status: number,
  data: unknown = {},
  message = `Request failed with status code ${status}`
) => Object.assign(new Error(message), { isAxiosError: true, response: { status, data } });
const RAW = /status code|request failed|axioserror/i;

describe('userFacingErrorText', () => {
  it.each([
    ['expired', { code: 'subscription_expired', reason: 'expired' }, 'Licenca je istekla'],
    ['suspended', { code: 'licence_blocked', reason: 'suspended' }, 'Licenca je suspendovana'],
    ['revoked', { code: 'licence_blocked', reason: 'revoked' }, 'Licenca je opozvana'],
    ['cancelled', { code: 'licence_blocked', reason: 'cancelled' }, 'Pretplata je otkazana'],
  ])('402 %s uses the licence text', (_n, data, expected) => {
    const t = userFacingErrorText(http(402, data), FB);
    expect(t).toContain(expected);
    expect(t).not.toMatch(RAW);
  });

  it('402 without usable code (NONE / no_entitlement) is still a licence text', () => {
    for (const data of [{ code: 'no_entitlement' }, {}]) {
      const t = userFacingErrorText(http(402, data), FB);
      expect(t).not.toBe(FB);
      expect(t).not.toMatch(RAW);
    }
  });

  it('403 not-entitled and plain forbidden differ', () => {
    expect(
      userFacingErrorText(http(403, { message: 'Module "x" is not entitled for this tenant' }), FB)
    ).toBe('Nije u vašem paketu.');
    expect(userFacingErrorText(http(403, { message: 'Forbidden resource' }), FB)).toBe(
      'Nemate dozvolu za ovu radnju.'
    );
  });

  it('401, 429, 500 and raw 418 fall back', () => {
    for (const s of [401, 429, 500, 418]) expect(userFacingErrorText(http(s), FB)).toBe(FB);
  });

  it('offline axios error gets the offline text', () => {
    const err = Object.assign(new Error('Network Error'), { isAxiosError: true });
    expect(userFacingErrorText(err, FB)).toBe('Nema internet konekcije.');
  });

  it('plain Error message passes, raw transport wording and non-Errors fall back', () => {
    expect(userFacingErrorText(new Error('Pravilo je zaključano'), FB)).toBe(
      'Pravilo je zaključano'
    );
    expect(userFacingErrorText(new Error('Request failed with status code 418'), FB)).toBe(FB);
    expect(userFacingErrorText('boom', FB)).toBe(FB);
    expect(userFacingErrorText(undefined, FB)).toBe(FB);
  });
});

describe('registerPush failure reason (replaced call site)', () => {
  it('never carries raw axios text', async () => {
    const deps = {
      isDevice: true,
      platform: 'android',
      projectId: 'p',
      getPermission: async () => 'granted',
      getExpoToken: async () => 'ExponentPushToken[x]',
      postToken: async () => {
        throw http(418);
      },
      readTokenId: async () => null,
    } as unknown as PushDeps;
    const res = await registerPush(deps, {});
    expect(res.state).toBe('error');
    expect((res as { reason: string }).reason).not.toMatch(RAW);
  });
});
