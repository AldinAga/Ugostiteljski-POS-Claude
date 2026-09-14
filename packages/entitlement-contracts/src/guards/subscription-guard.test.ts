import { describe, it, expect } from 'vitest';
import { BaseSubscriptionGuard, type SubscriptionGuardContext } from './subscription-guard';
import type { EntitlementSnapshot } from '../types/entitlement-snapshot';

function makeSnapshot(overrides: Partial<EntitlementSnapshot> = {}): EntitlementSnapshot {
  return {
    tenant_id: 'tenant-1',
    subscription_id: 'sub-1',
    status: 'active',
    revision: 1,
    valid_from: new Date(Date.now() - 86_400_000).toISOString(),
    valid_until: new Date(Date.now() + 86_400_000).toISOString(),
    issued_at: new Date().toISOString(),
    features: ['pos'],
    locations_limit: null,
    users_limit: null,
    module_entitlements: [],
    nonce: 'nonce',
    key_id: 'key-1',
    ...overrides,
  };
}

const context: SubscriptionGuardContext = { tenantId: 'tenant-1', userId: 'user-1' };

// A minimal concrete guard that just runs the base validation - exercises the
// protected helpers (`validateBasicEntitlement`, `allowed`, `denied`) through
// their public surface, since BaseSubscriptionGuard is abstract.
class TestGuard extends BaseSubscriptionGuard {
  constructor(private readonly entitlement: EntitlementSnapshot) {
    super();
  }
  async check() {
    const basic = await this.validateBasicEntitlement(this.entitlement);
    if (basic) return basic;
    return this.allowed({ tenant: this.entitlement.tenant_id });
  }
}

describe('BaseSubscriptionGuard.validateBasicEntitlement', () => {
  it('allows access for an active, unexpired entitlement', async () => {
    const guard = new TestGuard(makeSnapshot());
    const result = await guard.check(context);
    expect(result.allowed).toBe(true);
  });

  it('denies access for an expired entitlement (this is the hard-lock trigger)', async () => {
    const guard = new TestGuard(
      makeSnapshot({
        valid_from: new Date(Date.now() - 2 * 86_400_000).toISOString(),
        valid_until: new Date(Date.now() - 86_400_000).toISOString(),
      })
    );
    const result = await guard.check(context);
    expect(result.allowed).toBe(false);
    expect(result.details).toMatchObject({ type: 'expiration' });
  });

  it('denies access for a non-active status even within the valid date window', async () => {
    // validateEntitlementNotExpired() itself checks status (suspended/expired) as part
    // of the expiration check, so this is caught as type "expiration" before the
    // guard's separate `status !== 'active'` branch is ever reached.
    const guard = new TestGuard(makeSnapshot({ status: 'suspended' }));
    const result = await guard.check(context);
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('suspended');
    expect(result.details).toMatchObject({ type: 'expiration' });
  });

  it('denies access via the status branch for a status the expiration check does not catch', async () => {
    // There is no third EntitlementStatus value, so exercise the guard's own
    // `status !== 'active'` branch directly by bypassing validateEntitlementNotExpired's
    // overlapping suspended/expired checks - simulate that by using an otherwise-valid
    // entitlement whose status is a value outside the checked set at the type level.
    const snapshot = makeSnapshot({ status: 'pending' as EntitlementSnapshot['status'] });
    const guard = new TestGuard(snapshot);
    const result = await guard.check(context);
    expect(result.allowed).toBe(false);
    expect(result.details).toMatchObject({ type: 'status', status: 'pending' });
  });
});

describe('BaseSubscriptionGuard.allowed / denied helpers', () => {
  class HelperGuard extends BaseSubscriptionGuard {
    async check() {
      return this.allowed({ note: 'ok' });
    }
    publicDenied(reason: string) {
      return this.denied(reason, { code: 'X' });
    }
  }

  it('allowed() returns { allowed: true } with the given details', async () => {
    const guard = new HelperGuard();
    const result = await guard.check(context);
    expect(result).toEqual({ allowed: true, details: { note: 'ok' } });
  });

  it('denied() returns { allowed: false } with reason and details', () => {
    const guard = new HelperGuard();
    const result = guard.publicDenied('not entitled');
    expect(result).toEqual({ allowed: false, reason: 'not entitled', details: { code: 'X' } });
  });
});
