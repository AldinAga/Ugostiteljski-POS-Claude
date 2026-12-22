import { tenantsWithNotifications } from './owner-digest.service';

/**
 * The daily digest used to read plans/subscriptions; those tables are gone and the licence
 * from Centralni admin (tenant_licence_state) is the only record of what a restaurant bought.
 * These cases pin that the job honours the same verdict LicenceGuard gives a request.
 */
describe('tenantsWithNotifications', () => {
  const now = new Date('2026-10-13T12:00:00Z');
  const future = new Date('2026-12-01T00:00:00Z');
  const past = new Date('2026-10-01T00:00:00Z');
  const row = (over: Partial<Parameters<typeof tenantsWithNotifications>[0][number]>) => ({
    tenantId: 't',
    status: 'active',
    modules: ['identity', 'notifications'],
    limits: {},
    currentPeriodEnd: future,
    graceUntil: future,
    ...over,
  });

  it('includes an active licence that carries notifications', () => {
    expect(tenantsWithNotifications([row({ tenantId: 'a' })], now)).toEqual(['a']);
  });

  it('excludes a licence without the notifications module', () => {
    expect(tenantsWithNotifications([row({ modules: ['identity', 'orders'] })], now)).toEqual([]);
  });

  it('a cancelled, revoked or suspended subscription gets no digest even inside its window', () => {
    for (const subscriptionStatus of ['cancelled', 'revoked', 'suspended']) {
      expect(tenantsWithNotifications([row({ subscriptionStatus })], now)).toEqual([]);
    }
    expect(tenantsWithNotifications([row({ subscriptionStatus: 'active' })], now)).toEqual(['t']);
  });

  it('excludes a licence past its grace window even though the stored status says active', () => {
    expect(
      tenantsWithNotifications([row({ graceUntil: past, currentPeriodEnd: past })], now)
    ).toEqual([]);
  });

  it('excludes a never-checked (NULL status) and an expired licence', () => {
    expect(
      tenantsWithNotifications([row({ status: null }), row({ status: 'expired' })], now)
    ).toEqual([]);
  });

  it('keeps a licence in grace (paid period over, grace still running)', () => {
    expect(tenantsWithNotifications([row({ tenantId: 'g', currentPeriodEnd: past })], now)).toEqual(
      ['g']
    );
  });
});
