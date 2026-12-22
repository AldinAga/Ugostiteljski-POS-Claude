import { LicenceStateService, resolveLicence } from './licence-state.service';

const NOW = new Date('2026-10-13T12:00:00Z');
const iso = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);
const HOUR = 3_600_000;

function row(over: Record<string, unknown> = {}) {
  return {
    tenantId: 't1',
    subscriptionId: 's1',
    status: 'active',
    subscriptionStatus: 'active',
    modules: ['orders', 'catalog'],
    limits: { locations: 3, devices: null },
    currentPeriodEnd: iso(10 * HOUR),
    graceUntil: iso(20 * HOUR),
    checkedAt: iso(-HOUR),
    ...over,
  };
}

describe('resolveLicence', () => {
  it('no row -> NONE with nothing entitled', () => {
    const l = resolveLicence(undefined, NOW);
    expect(l.state).toBe('NONE');
    expect(l.modules.size).toBe(0);
  });

  it('a row that was never checked (status NULL) is NONE, not VALID', () => {
    expect(resolveLicence(row({ status: null }), NOW).state).toBe('NONE');
  });

  it("status 'none' -> NONE", () => {
    expect(resolveLicence(row({ status: 'none' }), NOW).state).toBe('NONE');
  });

  it('active and inside the paid period -> VALID with modules and limits', () => {
    const l = resolveLicence(row(), NOW);
    expect(l.state).toBe('VALID');
    expect([...l.modules].sort()).toEqual(['catalog', 'orders']);
    expect(l.limits).toEqual({ locations: 3, devices: null });
  });

  it('active, past the period end but inside grace -> GRACE', () => {
    expect(resolveLicence(row({ currentPeriodEnd: iso(-HOUR) }), NOW).state).toBe('GRACE');
  });

  it('active but past grace_until (parent unreachable, nothing refreshed) -> EXPIRED', () => {
    const l = resolveLicence(
      row({ currentPeriodEnd: iso(-30 * HOUR), graceUntil: iso(-HOUR) }),
      NOW
    );
    expect(l.state).toBe('EXPIRED');
    expect(l.modules.size).toBe(0);
  });

  it('active but past the period end with no grace window -> EXPIRED', () => {
    expect(resolveLicence(row({ currentPeriodEnd: iso(-HOUR), graceUntil: null }), NOW).state).toBe(
      'EXPIRED'
    );
  });

  it('active with NULL grace_until is EXPIRED (fail closed), even inside the paid period', () => {
    expect(resolveLicence(row({ graceUntil: null }), NOW).state).toBe('EXPIRED');
  });

  it.each([
    ['expired', 'expired'],
    ['suspended', 'suspended'],
    ['revoked', 'revoked'],
    ['cancelled', 'cancelled'],
    ['something-new', 'suspended'],
  ])("status '%s' -> EXPIRED with reason '%s' even if dates are in the future", (s, reason) => {
    const l = resolveLicence(row({ status: s }), NOW);
    expect(l.state).toBe('EXPIRED');
    expect(l.reason).toBe(reason);
  });

  it('only a lapsed grace window is an "expired" reason; active without grace_until is a block', () => {
    expect(
      resolveLicence(row({ currentPeriodEnd: iso(-30 * HOUR), graceUntil: iso(-HOUR) }), NOW).reason
    ).toBe('expired');
    expect(resolveLicence(row({ graceUntil: null }), NOW).reason).toBe('suspended');
  });

  it('VALID, GRACE and NONE carry no reason', () => {
    expect(resolveLicence(row(), NOW).reason).toBeUndefined();
    expect(resolveLicence(undefined, NOW).reason).toBeUndefined();
  });

  describe('lapsedReadable: only a genuine expiry may be read after the licence lapsed', () => {
    it("status 'expired' and an active row past grace_until are readable", () => {
      expect(resolveLicence(row({ status: 'expired' }), NOW).lapsedReadable).toBe(true);
      expect(resolveLicence(row({ graceUntil: iso(-HOUR) }), NOW).lapsedReadable).toBe(true);
    });

    it.each(['suspended', 'revoked', 'cancelled', 'whatever'])(
      "status '%s' is locked completely (EXPIRED to the UIs, but not readable)",
      (s) => {
        const l = resolveLicence(row({ status: s }), NOW);
        expect(l.state).toBe('EXPIRED');
        expect(l.lapsedReadable).toBe(false);
      }
    );

    it('an active row without grace_until is not readable: we cannot tell it expired', () => {
      const l = resolveLicence(row({ graceUntil: null }), NOW);
      expect(l.state).toBe('EXPIRED');
      expect(l.lapsedReadable).toBe(false);
    });

    it('NONE, VALID and GRACE are never marked readable', () => {
      expect(resolveLicence(row({ status: 'none' }), NOW).lapsedReadable).toBeUndefined();
      expect(resolveLicence(row(), NOW).lapsedReadable).toBeUndefined();
      expect(
        resolveLicence(row({ currentPeriodEnd: iso(-HOUR), graceUntil: iso(HOUR) }), NOW)
          .lapsedReadable
      ).toBeUndefined();
    });
  });

  it('ignores junk in modules/limits instead of throwing', () => {
    const l = resolveLicence(row({ modules: ['orders', 7, null], limits: { a: 'x', b: 2 } }), NOW);
    expect([...l.modules]).toEqual(['orders']);
    expect(l.limits).toEqual({ b: 2 });
  });
});

describe('LicenceStateService', () => {
  it('reads the tenant row by primary key and resolves it', async () => {
    const db = {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [row()] }) }) }),
    };
    const svc = new LicenceStateService(db as any);
    expect((await svc.getForTenant('t1', NOW)).state).toBe('VALID');
  });

  it('missing row -> NONE', async () => {
    const db = {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    };
    const svc = new LicenceStateService(db as any);
    expect((await svc.getForTenant('t1', NOW)).state).toBe('NONE');
  });
});
