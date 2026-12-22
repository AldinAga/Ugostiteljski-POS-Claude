/**
 * Both clients' failure handlers tell the licence-lock store about a 402 or a gateway 423, and
 * leave every other failure alone. The screens read only that store, so this is the wiring the
 * disabled "add item" tiles and the banner depend on.
 */
import type { AxiosError } from 'axios';
import { beforeEach, describe, expect, it } from 'vitest';
import { handleApiError } from './client';
import { handleGatewayError } from './gatewayClient';
import { useLicenceLockStore } from '@/stores/licenceLock';

function failure(status: number, data?: unknown): AxiosError {
  return {
    isAxiosError: true,
    config: { url: '/orders' },
    response: { status, data },
  } as unknown as AxiosError;
}

describe.each([
  ['cloud client', handleApiError],
  ['gateway client', handleGatewayError],
])('%s', (_name, handle) => {
  beforeEach(() => useLicenceLockStore.getState().clear());

  it('records a licence 402', () => {
    handle(failure(402, { code: 'licence_blocked', reason: 'suspended' }));
    expect(useLicenceLockStore.getState().lock).toMatchObject({
      source: 'cloud',
      code: 'licence_blocked',
      reason: 'suspended',
    });
  });

  it('records the gateway hard lock', () => {
    handle(failure(423, { error: 'Locked', reasonCode: 'EXPIRED' }));
    expect(useLicenceLockStore.getState().lock).toMatchObject({ source: 'gateway' });
  });

  it('ignores a server error', () => {
    handle(failure(500, { message: 'Baza nije dostupna' }));
    expect(useLicenceLockStore.getState().lock).toBeNull();
  });
});
