import { UnauthorizedException } from '@nestjs/common';
import {
  LoginCandidate,
  MAX_DISCOVERY_CANDIDATES,
  selectVerifiedTenants,
} from './login-discovery.service';
import { LoginDiscoveryController } from './login-discovery.controller';

const cand = (tenantId: string, tenantName: string, passwordHash: string): LoginCandidate => ({
  tenantId,
  tenantName,
  passwordHash,
});

// verify() stand-in: a hash "matches" when it equals `ok:<password>`.
const verify = jest.fn(async (plain: string, stored: string) => stored === `ok:${plain}`);
const dummy = jest.fn(async () => 'dummy-hash');

beforeEach(() => {
  verify.mockClear();
  dummy.mockClear();
});

describe('selectVerifiedTenants', () => {
  it('returns only tenants whose hash verifies, sorted by name', async () => {
    const out = await selectVerifiedTenants(
      [
        cand('t2', 'Zlatna ribica', 'ok:pw'),
        cand('t1', 'Avlija', 'ok:pw'),
        cand('t3', 'Kafana', 'ok:other'),
      ],
      'pw',
      verify,
      dummy
    );
    expect(out).toEqual([
      { tenantId: 't1', tenantName: 'Avlija' },
      { tenantId: 't2', tenantName: 'Zlatna ribica' },
    ]);
  });

  it('verifies every candidate even after the first match (no early exit)', async () => {
    await selectVerifiedTenants(
      [cand('t1', 'A', 'ok:pw'), cand('t2', 'B', 'ok:pw'), cand('t3', 'C', 'ok:pw')],
      'pw',
      verify,
      dummy
    );
    const real = verify.mock.calls.filter(([, stored]) => stored === 'ok:pw');
    expect(real).toHaveLength(3);
  });

  it('verifies against the dummy hash when there are no candidates', async () => {
    const out = await selectVerifiedTenants([], 'pw', verify, dummy);
    expect(out).toEqual([]);
    expect(dummy).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledWith('pw', 'dummy-hash');
  });

  it.each([0, 1, 3, 10, 12])(
    'always performs exactly MAX_DISCOVERY_CANDIDATES verifies (%i candidates)',
    async (n) => {
      const candidates = Array.from({ length: n }, (_, i) => cand(`t${i}`, `N${i}`, 'ok:pw'));
      await selectVerifiedTenants(candidates, 'bad', verify, dummy);
      expect(verify).toHaveBeenCalledTimes(MAX_DISCOVERY_CANDIDATES);
    }
  );
});

describe('LoginDiscoveryController', () => {
  const turnstile: any = { isEnabled: jest.fn(async () => false), verify: jest.fn() };

  async function callWith(candidates: LoginCandidate[], password: string) {
    const discovery: any = {
      discover: (_email: string, pw: string) =>
        selectVerifiedTenants(candidates, pw, verify, dummy),
    };
    const controller = new LoginDiscoveryController(discovery, turnstile);
    return controller.discover(
      { email: 'marko@demo.rs', password } as any,
      {
        ip: '1.1.1.1',
      } as any
    );
  }

  it('rejects a wrong password identically whether the email exists in 0 or 3 tenants', async () => {
    const none = await callWith([], 'bad').catch((e) => e);
    const three = await callWith(
      [cand('t1', 'A', 'ok:pw'), cand('t2', 'B', 'ok:pw'), cand('t3', 'C', 'ok:pw')],
      'bad'
    ).catch((e) => e);
    expect(none).toBeInstanceOf(UnauthorizedException);
    expect(three).toBeInstanceOf(UnauthorizedException);
    expect(three.getResponse()).toEqual(none.getResponse());
    expect(JSON.stringify(three.getResponse())).toContain('Invalid email or password');
    expect(JSON.stringify(three.getResponse())).not.toMatch(/"A"|"B"|"C"|t1|t2|t3/);
  });

  it('returns the matching tenants for a correct password', async () => {
    await expect(
      callWith([cand('t1', 'Avlija', 'ok:pw'), cand('t2', 'Bašta', 'ok:x')], 'pw')
    ).resolves.toEqual({ tenants: [{ tenantId: 't1', tenantName: 'Avlija' }] });
  });

  it('enforces Turnstile when the operator enabled it', async () => {
    turnstile.isEnabled.mockResolvedValueOnce(true);
    turnstile.verify.mockResolvedValueOnce(false);
    await expect(callWith([cand('t1', 'A', 'ok:pw')], 'pw')).rejects.toBeInstanceOf(
      UnauthorizedException
    );
  });
});
