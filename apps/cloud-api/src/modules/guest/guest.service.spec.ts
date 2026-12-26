import { GuestService } from './guest.service';
import { GuestQrTokenService } from '../../common/guest-qr-token.service';
import { AuthTokenService } from '../auth/auth-token.service';

/**
 * Minimal select-chain double: each `.limit()` resolves to the next queued result, in
 * the order redeemTableToken issues its selects (table row, existing guest employee,
 * tenant row). The guest employee already exists, so no insert path is touched.
 */
const VALID_LICENCE = { state: 'VALID', lapsedReadable: false };

function serviceWithTenant(
  tenant: Record<string, unknown> | undefined,
  licence: Record<string, unknown> = VALID_LICENCE
) {
  const results: unknown[][] = [
    [
      {
        tableId: 'tbl1',
        tableNumber: 4,
        tableName: null,
        tableActive: true,
        areaActive: true,
        locationId: 'loc1',
        tenantId: 't1',
        currency: 'RSD',
      },
    ],
    [{ id: 'guest-emp' }],
    tenant ? [tenant] : [],
  ];
  const chain: any = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    limit: () => Promise.resolve(results.shift() ?? []),
  };
  const db = { select: jest.fn(() => chain) };
  const qr = {
    verifyTableToken: jest.fn().mockReturnValue('tbl1'),
  } as unknown as GuestQrTokenService;
  const tokens = {
    issueAccessToken: jest.fn().mockReturnValue({ token: 'jwt', expiresIn: 10800 }),
  } as unknown as AuthTokenService;
  const licenceState = { getForTenant: jest.fn().mockResolvedValue(licence) } as any;
  return new GuestService(db as any, qr, tokens, licenceState);
}

describe('GuestService.redeemTableToken licence', () => {
  const tenant = { name: 'Pravi', branding: {}, isDemo: false };

  it.each([
    ['suspended', { state: 'EXPIRED', reason: 'suspended', lapsedReadable: false }],
    ['cancelled', { state: 'EXPIRED', reason: 'cancelled', lapsedReadable: false }],
    ['none', { state: 'NONE', lapsedReadable: false }],
  ])('a %s licence issues no session: 402 without a reason', async (_n, licence) => {
    const service = serviceWithTenant(tenant, licence);
    await expect(service.redeemTableToken('valid-token')).rejects.toMatchObject({
      status: 402,
      response: { code: 'licence_blocked' },
    });
    await service.redeemTableToken('valid-token').catch((e) => {
      expect(e.getResponse()).not.toHaveProperty('reason');
    });
  });

  it('a genuine expiry still issues the session (the guest reads the menu)', async () => {
    const service = serviceWithTenant(tenant, {
      state: 'EXPIRED',
      reason: 'expired',
      lapsedReadable: true,
    });
    await expect(service.redeemTableToken('valid-token')).resolves.toMatchObject({
      accessToken: 'jwt',
    });
  });
});

describe('GuestService.redeemTableToken isDemo', () => {
  it('includes isDemo from the tenant row in the guest session', async () => {
    const service = serviceWithTenant({ name: 'Demo', branding: {}, isDemo: true });
    const session = await service.redeemTableToken('valid-token');
    expect(session.isDemo).toBe(true);
  });

  it('reports isDemo = false for a real tenant', async () => {
    const service = serviceWithTenant({ name: 'Pravi', branding: {}, isDemo: false });
    const session = await service.redeemTableToken('valid-token');
    expect(session.isDemo).toBe(false);
  });

  it('reports isDemo = false when the tenant row is missing', async () => {
    const service = serviceWithTenant(undefined);
    const session = await service.redeemTableToken('valid-token');
    expect(session.isDemo).toBe(false);
  });
});
