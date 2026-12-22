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

  it('keeps the lock when a later, unrelated failure is reported', () => {
    useLicenceLockStore.getState().report(failure(402, { code: 'no_entitlement' }));
    useLicenceLockStore.getState().report(failure(500));
    expect(useLicenceLockStore.getState().lock).toMatchObject({ code: 'no_entitlement' });
  });
});
