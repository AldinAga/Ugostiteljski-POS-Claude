import { describe, it, expect } from 'vitest';
import { snapshotKey } from './snapshotScope';

describe('snapshotKey', () => {
  it('differs per tenant and per user for the same request key', () => {
    const a = snapshotKey({ tenantId: 't1', id: 'u1' }, 'owner:dashboard');
    expect(a).not.toBeNull();
    expect(snapshotKey({ tenantId: 't2', id: 'u1' }, 'owner:dashboard')).not.toBe(a);
    expect(snapshotKey({ tenantId: 't1', id: 'u2' }, 'owner:dashboard')).not.toBe(a);
  });

  it('is null with nobody signed in, so nothing is cached', () => {
    expect(snapshotKey(null, 'x')).toBeNull();
    expect(snapshotKey({ tenantId: '', id: 'u1' }, 'x')).toBeNull();
  });
});
