import { describe, expect, it } from 'vitest';
import { classifyApiError } from './apiErrors';

const httpErr = (status: number, message: unknown) => ({
  isAxiosError: true,
  response: { status, data: { statusCode: status, message } },
});

describe('classifyApiError', () => {
  it('classifies plan, dependency and override 403s as not_entitled but a permission 403 as forbidden', () => {
    expect(
      classifyApiError(httpErr(403, "Module 'analytics' is not entitled for this tenant"))
    ).toBe('not_entitled');
    expect(
      classifyApiError(
        httpErr(
          403,
          "Module 'inventory' requires dependency 'catalog', which is not entitled for this tenant"
        )
      )
    ).toBe('not_entitled');
    expect(
      classifyApiError(
        httpErr(403, "Module 'inventory' is disabled for this tenant by central override")
      )
    ).toBe('not_entitled');
    expect(classifyApiError(httpErr(403, 'Missing permission: owner.dashboard.view'))).toBe(
      'forbidden'
    );
    expect(classifyApiError(httpErr(403, ['array', 'message']))).toBe('forbidden');
  });

  it('maps 401, 429, 5xx, transport errors and junk', () => {
    expect(classifyApiError(httpErr(401, 'Unauthorized'))).toBe('unauthorized');
    expect(classifyApiError(httpErr(429, 'Too Many Requests'))).toBe('rate_limited');
    expect(classifyApiError(httpErr(503, 'x'))).toBe('server');
    expect(classifyApiError({ isAxiosError: true, code: 'ERR_NETWORK' })).toBe('offline');
    expect(classifyApiError(new Error('boom'))).toBe('unknown');
    expect(classifyApiError(undefined)).toBe('unknown');
  });
});
