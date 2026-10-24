import { ALL_MODULES } from '@pos/module-registry';
import { demoTenantName } from './demo-tenant.service';
import { DEMO_SUBSCRIPTION_ID, demoLicenceValues } from './demo-licence';
import { resolveLicence } from '../licence/licence-state.service';

// Two demos both called „Demo Restoran & Bar“ could only be told apart by slug in
// a list of demos (and broke a strict-mode E2E selector). The default name carries
// the slug's suffix; an explicit name is the salesperson's choice and kept as is.
describe('demoTenantName', () => {
  it('suffixes the default name with the slug tail so two demos differ', () => {
    expect(demoTenantName(undefined, 'demo-3f9a1c2b')).toBe('Demo Restoran & Bar #3f9a');
    expect(demoTenantName('  ', 'demo-00aa11bb')).toBe('Demo Restoran & Bar #00aa');
  });

  it('keeps an explicit name untouched (trimmed)', () => {
    expect(demoTenantName('  Kafana Kod Mike ', 'demo-3f9a1c2b')).toBe('Kafana Kod Mike');
  });
});

/**
 * The demo licence is what keeps a seeded demo usable now that licences come from Centralni
 * admin: LicenceGuard answers 402 to a tenant without an active, time-bounded row.
 */
describe('demoLicenceValues', () => {
  const now = new Date('2026-10-13T12:00:00Z');

  it('resolves to a VALID licence with every registry module (all 18) and no limits', () => {
    const row = demoLicenceValues('t-1', now);
    const licence = resolveLicence(row, now);
    expect(licence.state).toBe('VALID');
    expect([...licence.modules].sort()).toEqual(Object.keys(ALL_MODULES).sort());
    expect(licence.modules.size).toBe(18);
    expect(licence.limits).toEqual({});
  });

  it('is time-bounded (grace after the period) and keyed by a deterministic subscription id', () => {
    const row = demoLicenceValues('t-1', now);
    expect(row.subscriptionId).toBe(DEMO_SUBSCRIPTION_ID);
    expect(row.graceUntil.getTime()).toBeGreaterThan(row.currentPeriodEnd.getTime());
    // Still a real licence: far enough in the future it locks, it is not an open door.
    expect(resolveLicence(row, new Date(row.graceUntil.getTime() + 1)).state).toBe('EXPIRED');
  });
});
