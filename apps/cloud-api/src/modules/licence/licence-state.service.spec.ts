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
  it('a suspended row whose subscription is cancelled or revoked reads as that block, not a mere suspension', () => {
    const reason = (sub: string | null) =>
      resolveLicence(row({ status: 'suspended', subscriptionStatus: sub }), NOW).reason;
    expect(reason('cancelled')).toBe('cancelled');
    expect(reason('canceled')).toBe('cancelled');
    expect(reason('revoked')).toBe('revoked');
    expect(reason('active')).toBe('suspended');
    expect(reason(null)).toBe('suspended');
  });

  describe('trial subscriptions are an ordinary licence in their window', () => {
    it.each(['trial', 'trialing', 'TRIALING'])('%s inside the paid period is VALID', (sub) => {
      const l = resolveLicence(row({ subscriptionStatus: sub }), NOW);
      expect(l.state).toBe('VALID');
      expect(l.modules.has('orders')).toBe(true);
    });

    it.each(['trial', 'trialing'])(
      '%s past the period but inside grace is GRACE, still entitled',
      (sub) => {
        const l = resolveLicence(
          row({ subscriptionStatus: sub, currentPeriodEnd: iso(-HOUR), graceUntil: iso(HOUR) }),
          NOW
        );
        expect(l.state).toBe('GRACE');
        expect(l.modules.has('orders')).toBe(true);
      }
    );

    it.each(['trial', 'trialing'])(
      '%s after grace is a genuine expiry: readable, nothing entitled',
      (sub) => {
        const l = resolveLicence(
          row({
            subscriptionStatus: sub,
            currentPeriodEnd: iso(-3 * HOUR),
            graceUntil: iso(-HOUR),
          }),
          NOW
        );
        expect(l).toMatchObject({ state: 'EXPIRED', reason: 'expired', lapsedReadable: true });
        expect(l.modules.size).toBe(0);
      }
    );
  });

  // Owner rule (28.12.): after a genuine expiry the restaurant can still read and finish what is
  // already open. The parent's expiry_mode (hard_lock) is NOT consulted here by decision; the
  // gateway is the one that decides what a till may still do. Pinned so that a future reader of
  // that field in the cloud is a conscious change, not an accident.
  it('an expiry_mode of hard_lock on the stored verdict does not change what the cloud allows', () => {
    const expired = row({
      status: 'expired',
      subscriptionStatus: 'active',
      expiryMode: 'hard_lock',
    });
    expect(resolveLicence(expired, NOW)).toMatchObject({
      state: 'EXPIRED',
      reason: 'expired',
      lapsedReadable: true,
    });
    const withGrace = row({
      expiryMode: 'hard_lock',
      graceUntil: iso(-HOUR),
      currentPeriodEnd: iso(-2 * HOUR),
    });
    expect(resolveLicence(withGrace, NOW).lapsedReadable).toBe(true);
  });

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
    ['something-new', 'unknown'],
  ])("status '%s' -> EXPIRED with reason '%s' even if dates are in the future", (s, reason) => {
    const l = resolveLicence(row({ status: s }), NOW);
    expect(l.state).toBe('EXPIRED');
    expect(l.reason).toBe(reason);
  });

  it('only a lapsed grace window is an "expired" reason; active without grace_until is a block', () => {
    expect(
      resolveLicence(row({ currentPeriodEnd: iso(-30 * HOUR), graceUntil: iso(-HOUR) }), NOW).reason
    ).toBe('expired');
    expect(resolveLicence(row({ graceUntil: null }), NOW).reason).toBe('unknown');
  });

  it('Central Admin sends a cancelled subscription as status none: no entitlement, nothing readable', () => {
    const l = resolveLicence(row({ status: 'none', subscriptionStatus: null }), NOW);
    expect(l.state).toBe('NONE');
    expect(l.modules.size).toBe(0);
    expect(l.reason).toBeUndefined();
  });

  it('expired + subscription_status: only a paid-period value is a genuine expiry', () => {
    for (const [sub, reason] of [
      [null, 'expired'],
      ['', 'expired'],
      ['trial', 'expired'],
      ['active', 'expired'],
      ['past_due', 'expired'],
      ['suspended', 'suspended'],
      ['cancelled', 'cancelled'],
      ['canceled', 'cancelled'],
      ['CANCELLED', 'cancelled'],
      ['revoked', 'revoked'],
      ['frozen', 'unknown'],
    ] as const) {
      expect(resolveLicence(row({ status: 'expired', subscriptionStatus: sub }), NOW).reason).toBe(
        reason
      );
    }
    // Same for an active row whose grace window has passed.
    expect(
      resolveLicence(
        row({
          currentPeriodEnd: iso(-30 * HOUR),
          graceUntil: iso(-HOUR),
          subscriptionStatus: 'cancelled',
        }),
        NOW
      ).reason
    ).toBe('cancelled');
  });

  it('an active row past grace with a suspended subscription is suspended, not expired', () => {
    const past = { currentPeriodEnd: iso(-30 * HOUR), graceUntil: iso(-HOUR) };
    expect(resolveLicence(row({ ...past, subscriptionStatus: 'suspended' }), NOW).reason).toBe(
      'suspended'
    );
  });

  it('an active row still inside its window but cancelled, revoked or suspended is locked', () => {
    for (const sub of ['cancelled', 'revoked', 'suspended']) {
      const l = resolveLicence(row({ subscriptionStatus: sub }), NOW);
      expect(l.state).toBe('EXPIRED');
      expect(l.reason).toBe(sub);
      expect(l.modules.size).toBe(0);
    }
    // an unrecognised value does not lock a licence that is still in its window
    expect(resolveLicence(row({ subscriptionStatus: 'frozen' }), NOW).state).toBe('VALID');
  });

  it('a cancelled subscription is never readable after the fact (lock completely)', () => {
    expect(
      resolveLicence(row({ status: 'expired', subscriptionStatus: 'cancelled' }), NOW).reason
    ).not.toBe('expired');
  });

  it('VALID, GRACE and NONE carry no reason', () => {
    expect(resolveLicence(row(), NOW).reason).toBeUndefined();
    expect(resolveLicence(row({ currentPeriodEnd: iso(-HOUR) }), NOW).reason).toBeUndefined();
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
