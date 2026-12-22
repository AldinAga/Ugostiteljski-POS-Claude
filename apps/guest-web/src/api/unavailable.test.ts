/** @author Ald1n <https://ald1n.com> */
import { describe, expect, it } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';
import { isServiceUnavailable } from './unavailable';

function httpError(status: number, data: unknown) {
  return new AxiosError('x', 'ERR', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data,
  });
}

describe('isServiceUnavailable', () => {
  // The 402 bodies from docs/licence-402-contract-for-clients.md, plus a body with no code.
  it.each([
    ['genuine expiry', { code: 'subscription_expired', reason: 'expired' }],
    ['suspended', { code: 'licence_blocked', reason: 'suspended' }],
    ['revoked', { code: 'licence_blocked', reason: 'revoked' }],
    ['cancelled', { code: 'licence_blocked', reason: 'cancelled' }],
    ['unknown status', { code: 'licence_blocked', reason: 'unknown' }],
    ['never licensed', { code: 'no_entitlement' }],
    ['a code this app has never seen', { code: 'something_new' }],
    ['no body at all', undefined],
  ])('treats a 402 (%s) as unavailable', (_name, body) => {
    expect(isServiceUnavailable(httpError(402, body))).toBe(true);
  });

  it('treats a module-off 403 as unavailable', () => {
    expect(
      isServiceUnavailable(httpError(403, { message: "Module 'orders' is not enabled" }))
    ).toBe(true);
  });

  it.each([400, 401, 404, 429, 500])('does not treat a %i as unavailable', (status) => {
    expect(isServiceUnavailable(httpError(status, { code: 'licence_blocked' }))).toBe(false);
  });

  it('does not treat an ordinary 403 or a non-axios error as unavailable', () => {
    expect(isServiceUnavailable(httpError(403, { message: 'Forbidden' }))).toBe(false);
    expect(isServiceUnavailable(new Error('boom'))).toBe(false);
  });
});
