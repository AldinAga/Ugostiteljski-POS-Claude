import { UnauthorizedException } from '@nestjs/common';
import { tenantOf } from './tenant-of';

describe('tenantOf', () => {
  it('returns the tenant established by the guard chain', () => {
    expect(tenantOf({ tenantId: 'tenant-a' })).toBe('tenant-a');
  });

  it('throws UnauthorizedException when the guard chain did not establish a tenant', () => {
    expect(() => tenantOf({})).toThrow(UnauthorizedException);
  });
});
