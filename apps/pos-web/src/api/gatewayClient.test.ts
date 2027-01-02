/**
 * Unit coverage for the gateway client's device-auth wiring.
 *
 * The pure helpers are exported precisely so this file does not have to stub axios internals:
 * `withDeviceAuthHeaders` is what the request interceptor is, and `isDeviceUnauthorized` +
 * `handleGatewayUnauthorized` are what the response interceptor is.
 */
import { AxiosHeaders, type AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APPROVAL_ASSERTION_HEADER,
  DEVICE_CREDENTIAL_HEADER,
  DEVICE_ID_HEADER,
  EMPLOYEE_ASSERTION_HEADER,
  PAIRING_ROUTE,
  PAIRING_ADOPT_PATH,
  handleGatewayUnauthorized,
  isDeviceUnauthorized,
  withDeviceAuthHeaders,
} from './gatewayClient';
import { readDeviceCredential, saveDeviceCredential } from '@/utils/deviceCredential';
import { clearEmployeeAssertion, setEmployeeAssertion } from '@/utils/employeeAssertion';
import { clearApprovalAssertion, setApprovalAssertion } from '@/utils/approvalAssertion';

function requestConfig(url: string): InternalAxiosRequestConfig {
  return { url, headers: new AxiosHeaders() } as InternalAxiosRequestConfig;
}

function axiosErrorWith(status: number, url: string): AxiosError {
  return {
    isAxiosError: true,
    config: { url },
    response: { status },
  } as unknown as AxiosError;
}

describe('withDeviceAuthHeaders — employee assertion', () => {
  beforeEach(() => {
    localStorage.clear();
    clearEmployeeAssertion();
  });

  // The gateway refuses payment and item voids without it: the device credential says which
  // till is calling, this says which employee is standing at it.
  it('sends X-Employee-Assertion while an employee is logged in', () => {
    saveDeviceCredential({ deviceId: 'dev-abc', credential: 'c0ffee' });
    setEmployeeAssertion('signed-assertion-1');

    const result = withDeviceAuthHeaders(requestConfig('/orders/o-1/payments/p-1/void'));

    expect(result.headers.get(EMPLOYEE_ASSERTION_HEADER)).toBe('signed-assertion-1');
  });

  // Review M6: it is a bearer statement; only the void routes need it.
  it.each(['/orders', '/orders/o-1/items', '/orders/o-1/payments', '/print/jobs'])(
    'does not send it on %s (not a void route)',
    (url) => {
      setEmployeeAssertion('signed-assertion-1');
      const result = withDeviceAuthHeaders(requestConfig(url));
      expect(result.headers.get(EMPLOYEE_ASSERTION_HEADER)).toBeFalsy();
    }
  );

  it.each([
    '/fiscal/invoices/d-1/refund',
    '/fiscal/invoices/d-1/copy',
    '/fiscal/invoices/d-1/resend',
    '/fiscal/training-mode',
  ])('sends it on the fiscal till route %s', (url) => {
    setEmployeeAssertion('signed-assertion-1');
    expect(withDeviceAuthHeaders(requestConfig(url)).headers.get(EMPLOYEE_ASSERTION_HEADER)).toBe(
      'signed-assertion-1'
    );
  });

  it('sends it when the fiscal profile is WRITTEN, not when it is read', () => {
    setEmployeeAssertion('signed-assertion-1');
    for (const method of ['post', 'patch']) {
      const write = { ...requestConfig('/fiscal/profiles'), method };
      expect(withDeviceAuthHeaders(write).headers.get(EMPLOYEE_ASSERTION_HEADER)).toBe(
        'signed-assertion-1'
      );
    }
    const get = { ...requestConfig('/fiscal/profiles'), method: 'get' };
    expect(withDeviceAuthHeaders(get).headers.get(EMPLOYEE_ASSERTION_HEADER)).toBeFalsy();
  });

  it('does not send it on plain fiscal issuance or listing', () => {
    setEmployeeAssertion('signed-assertion-1');
    for (const url of ['/fiscal/invoices', '/fiscal/invoices/d-1']) {
      expect(
        withDeviceAuthHeaders(requestConfig(url)).headers.get(EMPLOYEE_ASSERTION_HEADER)
      ).toBeFalsy();
    }
  });

  it('sends it on the item void route too', () => {
    setEmployeeAssertion('signed-assertion-1');
    const result = withDeviceAuthHeaders(requestConfig('/orders/o-1/items/i-1/void'));
    expect(result.headers.get(EMPLOYEE_ASSERTION_HEADER)).toBe('signed-assertion-1');
  });

  // Approving a waiting device on the till needs a manager, which only the assertion can say.
  it.each(['/api/pairing/requests', '/api/pairing/requests/req-1/approve-local'])(
    'sends it on %s (approving a waiting device)',
    (url) => {
      setEmployeeAssertion('signed-assertion-1');
      const result = withDeviceAuthHeaders(requestConfig(url));
      expect(result.headers.get(EMPLOYEE_ASSERTION_HEADER)).toBe('signed-assertion-1');
    }
  );

  // A new device's own request and poll carry no employee: nobody is logged in on it.
  it.each(['/api/pairing/requests/req-1', '/api/pairing/requests/req-1/other'])(
    'does not send it on %s',
    (url) => {
      setEmployeeAssertion('signed-assertion-1');
      const result = withDeviceAuthHeaders(requestConfig(url));
      expect(result.headers.get(EMPLOYEE_ASSERTION_HEADER)).toBeFalsy();
    }
  );

  it('sends no assertion after it is cleared (logout)', () => {
    saveDeviceCredential({ deviceId: 'dev-abc', credential: 'c0ffee' });
    setEmployeeAssertion('signed-assertion-1');
    clearEmployeeAssertion();

    const result = withDeviceAuthHeaders(requestConfig('/orders/o-1/payments/p-1/void'));

    expect(result.headers.get(EMPLOYEE_ASSERTION_HEADER)).toBeFalsy();
  });

  it('never sends it on the adopt route', () => {
    setEmployeeAssertion('signed-assertion-1');

    const result = withDeviceAuthHeaders(requestConfig(PAIRING_ADOPT_PATH));

    expect(result.headers.get(EMPLOYEE_ASSERTION_HEADER)).toBeFalsy();
  });
});

describe('withDeviceAuthHeaders', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('sends X-Device-ID and X-Device-Credential once the terminal is paired', () => {
    saveDeviceCredential({ deviceId: 'dev-abc', credential: 'c0ffee' });

    const result = withDeviceAuthHeaders(requestConfig('/fiscal/invoices'));

    expect(result.headers.get(DEVICE_ID_HEADER)).toBe('dev-abc');
    expect(result.headers.get(DEVICE_CREDENTIAL_HEADER)).toBe('c0ffee');
  });

  it.each(['/orders', '/orders/o-1/items', '/orders/o-1/payments', '/print/jobs', '/printers'])(
    'attaches the headers to %s — every gateway route is behind the default-deny hook',
    (url) => {
      saveDeviceCredential({ deviceId: 'dev-abc', credential: 'c0ffee' });

      const result = withDeviceAuthHeaders(requestConfig(url));

      expect(result.headers.get(DEVICE_ID_HEADER)).toBe('dev-abc');
      expect(result.headers.get(DEVICE_CREDENTIAL_HEADER)).toBe('c0ffee');
    }
  );

  it('sends nothing when the terminal is unpaired (the gateway 401 drives the recovery)', () => {
    const result = withDeviceAuthHeaders(requestConfig('/fiscal/invoices'));

    expect(result.headers.get(DEVICE_ID_HEADER)).toBeFalsy();
    expect(result.headers.get(DEVICE_CREDENTIAL_HEADER)).toBeFalsy();
  });

  it('never sends a credential on the adopt route, which is the unauthenticated one', () => {
    saveDeviceCredential({ deviceId: 'dev-abc', credential: 'c0ffee' });

    const result = withDeviceAuthHeaders(requestConfig(PAIRING_ADOPT_PATH));

    expect(result.headers.get(DEVICE_ID_HEADER)).toBeFalsy();
    expect(result.headers.get(DEVICE_CREDENTIAL_HEADER)).toBeFalsy();
  });

  it('treats a half-written credential pair as unpaired', () => {
    localStorage.setItem('pos_gateway_device_id', 'dev-abc');

    const result = withDeviceAuthHeaders(requestConfig('/orders'));

    expect(result.headers.get(DEVICE_ID_HEADER)).toBeFalsy();
  });
});

describe('isDeviceUnauthorized', () => {
  it('recognises the gateway 401', () => {
    expect(isDeviceUnauthorized(axiosErrorWith(401, '/orders'))).toBe(true);
  });

  it.each([400, 403, 404, 429, 500, 503])('ignores %i', (status) => {
    expect(isDeviceUnauthorized(axiosErrorWith(status, '/orders'))).toBe(false);
  });

  it('ignores a 401 on the adopt route so a refused adoption cannot bounce the screen', () => {
    expect(isDeviceUnauthorized(axiosErrorWith(401, PAIRING_ADOPT_PATH))).toBe(false);
  });

  it('ignores a transport failure with no response at all', () => {
    expect(
      isDeviceUnauthorized({ isAxiosError: true, config: { url: '/orders' } } as AxiosError)
    ).toBe(false);
  });
});

describe('handleGatewayUnauthorized', () => {
  const originalLocation = window.location;

  beforeEach(() => {
    localStorage.clear();
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: { ...originalLocation, pathname: '/payment', href: 'http://localhost/payment' },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: originalLocation,
    });
    vi.restoreAllMocks();
  });

  it('drops the dead credential and sends the terminal back to the pairing screen', () => {
    saveDeviceCredential({ deviceId: 'dev-abc', credential: 'c0ffee' });

    handleGatewayUnauthorized();

    // The gateway returns ONE uniform 401 for unknown/revoked/wrong, so there is nothing to
    // distinguish and nothing to retry — the credential is simply gone.
    expect(readDeviceCredential()).toBeNull();
    expect(window.location.href).toBe(PAIRING_ROUTE);
  });

  it('does not re-navigate when already on the pairing screen (no redirect loop)', () => {
    window.location.pathname = PAIRING_ROUTE;
    window.location.href = 'http://localhost/pairing';
    saveDeviceCredential({ deviceId: 'dev-abc', credential: 'c0ffee' });

    handleGatewayUnauthorized();

    expect(readDeviceCredential()).toBeNull();
    expect(window.location.href).toBe('http://localhost/pairing');
  });
});

describe('withDeviceAuthHeaders — storno approval', () => {
  beforeEach(() => {
    localStorage.clear();
    clearApprovalAssertion();
  });
  afterEach(() => clearApprovalAssertion());

  it('sends X-Approval-Assertion on the refund route only', () => {
    saveDeviceCredential({ deviceId: 'dev-abc', credential: 'c0ffee' });
    setApprovalAssertion('approval-1');
    expect(
      withDeviceAuthHeaders(requestConfig('/fiscal/invoices/doc-1/refund')).headers.get(
        APPROVAL_ASSERTION_HEADER
      )
    ).toBe('approval-1');
  });

  it('sends X-Approval-Assertion on the resend route too, and only on exactly that path', () => {
    saveDeviceCredential({ deviceId: 'dev-abc', credential: 'c0ffee' });
    setApprovalAssertion('approval-1');
    expect(
      withDeviceAuthHeaders(requestConfig('/fiscal/invoices/doc-1/resend')).headers.get(
        APPROVAL_ASSERTION_HEADER
      )
    ).toBe('approval-1');
    for (const url of ['/fiscal/invoices/doc-1/resend/x', '/fiscal/invoices/resend']) {
      expect(
        withDeviceAuthHeaders(requestConfig(url)).headers.get(APPROVAL_ASSERTION_HEADER)
      ).toBeFalsy();
    }
  });

  it.each([
    '/fiscal/invoices/doc-1/copy',
    '/fiscal/invoices',
    '/fiscal/profiles',
    '/orders/o-1/payments/p-1/void',
    '/print/jobs',
  ])('does not send it on %s (a bearer token goes only where it is needed)', (url) => {
    setApprovalAssertion('approval-1');
    expect(
      withDeviceAuthHeaders(requestConfig(url)).headers.get(APPROVAL_ASSERTION_HEADER)
    ).toBeFalsy();
  });

  it('sends nothing once the approval has been cleared', () => {
    setApprovalAssertion('approval-1');
    clearApprovalAssertion();
    expect(
      withDeviceAuthHeaders(requestConfig('/fiscal/invoices/doc-1/refund')).headers.get(
        APPROVAL_ASSERTION_HEADER
      )
    ).toBeFalsy();
  });
});
