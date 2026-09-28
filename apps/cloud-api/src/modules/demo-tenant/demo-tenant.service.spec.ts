import { Logger } from '@nestjs/common';
import { DemoTenantService, demoTenantName } from './demo-tenant.service';

// Two demos both called „Demo Restoran & Bar“ could only be told apart by slug in
// central admin (and broke a strict-mode E2E selector). The default name carries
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
 * create()'s compensation path: when the subscription fails the half-made demo is
 * torn down, and the caller always sees the subscription error — never a teardown
 * error that would hide the cause.
 */
describe('DemoTenantService.create compensation', () => {
  function build(teardown: 'ok' | 'fails') {
    const plan = { id: 'plan-1' };
    const chain: any = {
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => Promise.resolve([plan]),
    };
    const transaction = jest
      .fn()
      // 1st: the create transaction (its body is covered by the Postgres tier).
      .mockResolvedValueOnce({ tenantId: 't-1', locationId: 'l-1' })
      // 2nd: the teardown transaction.
      .mockImplementationOnce(() =>
        teardown === 'ok' ? Promise.resolve() : Promise.reject(new Error('teardown boom'))
      );
    const db = { select: () => chain, transaction };
    const subscriptions = { create: jest.fn().mockRejectedValue(new Error('no subscription')) };
    return { service: new DemoTenantService(db as any, subscriptions as any), transaction };
  }

  let logged: jest.SpyInstance;
  beforeEach(() => {
    logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => logged.mockRestore());

  it('tears down and rethrows the subscription error', async () => {
    const { service, transaction } = build('ok');
    await expect(service.create({})).rejects.toThrow('no subscription');
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(logged).not.toHaveBeenCalled();
  });

  it('rethrows the subscription error, not the teardown error, and logs the orphan', async () => {
    const { service } = build('fails');
    await expect(service.create({})).rejects.toThrow('no subscription');
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('t-1'));
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('teardown boom'));
  });
});
