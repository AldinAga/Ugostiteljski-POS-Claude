import { beforeEach, describe, expect, it } from 'vitest';
import { useLicenceLockStore } from './licenceLock';

const failure = (status: number, data?: unknown) => ({
  isAxiosError: true,
  response: { status, data },
});

describe('useLicenceLockStore', () => {
  beforeEach(() => useLicenceLockStore.getState().clear());

  it('starts unlocked and ignores failures that are not a licence lock', () => {
    expect(useLicenceLockStore.getState().lock).toBeNull();
    expect(useLicenceLockStore.getState().report(failure(500))).toBe(false);
    expect(useLicenceLockStore.getState().report(new Error('Network Error'))).toBe(false);
    expect(useLicenceLockStore.getState().lock).toBeNull();
  });

  it('remembers a 402 and forgets it on clear', () => {
    expect(
      useLicenceLockStore
        .getState()
        .report(failure(402, { code: 'licence_blocked', reason: 'suspended' }))
    ).toBe(true);
    expect(useLicenceLockStore.getState().lock).toMatchObject({
      code: 'licence_blocked',
      reason: 'suspended',
    });

    useLicenceLockStore.getState().clear();
    expect(useLicenceLockStore.getState().lock).toBeNull();
  });

  it('keeps the cloud lock and the gateway lock apart, and lifts them one at a time', () => {
    const store = useLicenceLockStore;
    store.getState().report(failure(423, { error: 'Locked', reasonCode: 'EXPIRED' }));
    store.getState().report(failure(402, { code: 'no_entitlement' }));

    // A cloud 402 does not overwrite the gateway's 423; the cashier is told the cloud's.
    expect(store.getState().gateway).toMatchObject({ source: 'gateway' });
    expect(store.getState().cloud).toMatchObject({ source: 'cloud', code: 'no_entitlement' });
    expect(store.getState().lock).toMatchObject({ source: 'cloud' });

    store.getState().clear('gateway');
    expect(store.getState().gateway).toBeNull();
    expect(store.getState().lock).toMatchObject({ source: 'cloud' });

    store.getState().report(failure(423, { error: 'Locked' }));
    store.getState().clear('cloud');
    expect(store.getState().cloud).toBeNull();
    expect(store.getState().lock).toMatchObject({ source: 'gateway' });

    store.getState().clear('gateway');
    expect(store.getState().lock).toBeNull();
  });

  it('keeps the lock when a later, unrelated failure is reported', () => {
    useLicenceLockStore.getState().report(failure(402, { code: 'no_entitlement' }));
    useLicenceLockStore.getState().report(failure(500));
    expect(useLicenceLockStore.getState().lock).toMatchObject({ code: 'no_entitlement' });
  });
});
