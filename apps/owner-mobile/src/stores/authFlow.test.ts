import { describe, expect, it, vi } from 'vitest';
import { getLicenceLock, setLicenceLock } from '../licence/licenceLock';
import { createAuthFlow, NoTenantsError, type AuthFlowDeps } from './authFlow';

const SESSION = {
  tokens: { accessToken: 'jwt', expiresAt: 1 },
  user: {
    id: 'e1',
    email: 'a@b.rs',
    firstName: '',
    lastName: '',
    tenantId: 't1',
    role: 'owner' as const,
    restaurants: [],
  },
};

function setup(tenants: Array<{ tenantId: string; tenantName: string }>) {
  const calls: string[] = [];
  const deps: AuthFlowDeps = {
    discover: vi.fn(async () => {
      calls.push('discover');
      return tenants;
    }),
    login: vi.fn(async () => {
      calls.push('login');
      return SESSION as never;
    }),
    persistSession: vi.fn(async () => void calls.push('persist')),
    startPushRegistration: vi.fn(() => void calls.push('push')),
    unregisterPush: vi.fn(async () => void calls.push('unregister')),
    clearSession: vi.fn(async () => void calls.push('clear')),
  };
  return { deps, calls, flow: createAuthFlow(deps) };
}

const ONE = [{ tenantId: 't1', tenantName: 'Avlija' }];
const TWO = [...ONE, { tenantId: 't2', tenantName: 'Kafana' }];

describe('authFlow.login', () => {
  it('signs straight in when the credentials open exactly one tenant', async () => {
    const { flow, deps, calls } = setup(ONE);
    await expect(flow.login('a@b.rs', 'pw')).resolves.toBeUndefined();
    expect(deps.login).toHaveBeenCalledWith({ email: 'a@b.rs', password: 'pw', tenantId: 't1' });
    // Push only after the session exists.
    expect(calls).toEqual(['discover', 'login', 'persist', 'push']);
    expect(flow.hasPendingCredentials()).toBe(false);
  });

  it('returns the list for the picker when there are several, and does not sign in yet', async () => {
    const { flow, deps } = setup(TWO);
    await expect(flow.login('a@b.rs', 'pw')).resolves.toEqual({ pickTenant: TWO });
    expect(deps.login).not.toHaveBeenCalled();
    expect(deps.startPushRegistration).not.toHaveBeenCalled();
    expect(flow.hasPendingCredentials()).toBe(true);
  });

  it('rejects a zero-tenant response instead of opening an empty picker', async () => {
    const { flow, deps } = setup([]);
    await expect(flow.login('a@b.rs', 'pw')).rejects.toBeInstanceOf(NoTenantsError);
    expect(deps.login).not.toHaveBeenCalled();
    expect(flow.hasPendingCredentials()).toBe(false);
  });
});

describe('authFlow.loginToTenant', () => {
  it('logs in to the chosen tenant with the held credentials, then forgets them', async () => {
    const { flow, deps, calls } = setup(TWO);
    await flow.login('a@b.rs', 'pw');
    await flow.loginToTenant('t2');
    expect(deps.login).toHaveBeenCalledWith({ email: 'a@b.rs', password: 'pw', tenantId: 't2' });
    expect(calls.slice(-3)).toEqual(['login', 'persist', 'push']);
    expect(flow.hasPendingCredentials()).toBe(false);
  });

  it('forgets the credentials even when the login fails', async () => {
    const { flow, deps } = setup(TWO);
    (deps.login as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('401'));
    await flow.login('a@b.rs', 'pw');
    await expect(flow.loginToTenant('t2')).rejects.toThrow('401');
    expect(flow.hasPendingCredentials()).toBe(false);
    await expect(flow.loginToTenant('t2')).rejects.toThrow(/istekla/);
  });

  it('cancelTenantPick clears the pending credentials', async () => {
    const { flow, deps } = setup(TWO);
    await flow.login('a@b.rs', 'pw');
    flow.cancelTenantPick();
    expect(flow.hasPendingCredentials()).toBe(false);
    await expect(flow.loginToTenant('t1')).rejects.toThrow(/istekla/);
    expect(deps.login).not.toHaveBeenCalled();
  });
});

describe('authFlow.logout', () => {
  it('unregisters push before clearing the session', async () => {
    const { flow, calls } = setup(ONE);
    await flow.logout();
    expect(calls).toEqual(['unregister', 'clear']);
  });

  it('still clears the session when push unregistration throws', async () => {
    const { flow, deps } = setup(ONE);
    (deps.unregisterPush as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('keychain'));
    await expect(flow.logout()).resolves.toBeUndefined();
    expect(deps.clearSession).toHaveBeenCalled();
  });
});

describe('authFlow licence lock', () => {
  it('drops the previous tenant licence lock when another tenant signs in', async () => {
    const { flow } = setup(TWO);
    await flow.login('a@b.rs', 'pw');
    setLicenceLock('subscription_expired');
    await flow.loginToTenant('t2');
    expect(getLicenceLock()).toBeNull();
  });
});
