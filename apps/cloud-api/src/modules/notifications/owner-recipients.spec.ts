import { isOwnerRoleName } from './owner-recipients.service';
import { DEFAULT_RULE_CATALOG } from './notification-rule-engine.service';

describe('isOwnerRoleName', () => {
  it('matches the same system roles RbacService treats as full access', () => {
    expect(isOwnerRoleName('Owner', true)).toBe(true);
    expect(isOwnerRoleName('admin', true)).toBe(true);
  });
  it('rejects non-system roles that merely share the name, and other roles', () => {
    expect(isOwnerRoleName('Owner', false)).toBe(false);
    expect(isOwnerRoleName('Konobar', true)).toBe(false);
  });
});

describe('owner-mobile catalog entries', () => {
  const byType = (t: string) => DEFAULT_RULE_CATALOG.find((r) => r.eventType === t);
  it('guest.request_created pushes with no cooldown (dedup is per request id)', () => {
    expect(byType('guest.request_created')).toMatchObject({
      channels: ['in_app', 'push'],
      cooldownSeconds: 0,
    });
  });
  it('sales.daily_summary pushes at most once per ~day per dedup key', () => {
    expect(byType('sales.daily_summary')).toMatchObject({
      channels: ['in_app', 'push'],
      cooldownSeconds: 72000,
    });
  });
});
