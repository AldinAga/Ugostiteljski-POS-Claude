import {
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  DemoLimitConfigError,
  demoConfigStatus,
  demoTenantLimit,
  usableDemoAdminToken,
} from './demo-config';
import { DEMO_ADMIN_ACTOR, DemoTenantController } from './demo-tenant.controller';

/**
 * The internal-token routes for demo tenants. The service owns the is_demo guard (real SQL:
 * test/postgres/demo-tenant-api.postgres.spec.ts); these prove who may call, what the status
 * route reveals, and that the seed guard of production applies.
 */
describe('DemoTenantController', () => {
  const TOKEN = 'demo-admin-token-for-tests-0123456789';
  const ID = '11111111-1111-4111-8111-111111111111';
  const ok = { 'x-internal-job-token': TOKEN };
  const env = { ...process.env };

  function build(token = TOKEN) {
    const service = {
      list: jest.fn().mockResolvedValue([]),
      createIdempotent: jest
        .fn()
        .mockResolvedValue({ replayed: false, credentials: { tenantId: ID } }),
      reset: jest.fn().mockResolvedValue({ tenantId: ID }),
      remove: jest.fn().mockResolvedValue(undefined),
    };
    return { controller: new DemoTenantController(service as any, token), service };
  }
  const res = () => ({ status: jest.fn(), setHeader: jest.fn() });

  afterEach(() => {
    process.env = { ...env };
  });

  describe('who may call', () => {
    const calls: Array<[string, (c: DemoTenantController, h: any) => unknown]> = [
      ['config', (c, h) => c.config(h)],
      ['list', (c, h) => c.list(h)],
      ['create', (c, h) => c.create({ ...h, 'idempotency-key': 'k' }, {}, res())],
      ['reset', (c, h) => c.reset(h, ID, res())],
      ['remove', (c, h) => c.remove(h, ID)],
    ];

    it.each(calls)('%s without any credentials is 401 and reaches nothing', async (_n, call) => {
      const { controller, service } = build();
      await expect(Promise.resolve().then(() => call(controller, {}))).rejects.toBeInstanceOf(
        UnauthorizedException
      );
      expect(service.list).not.toHaveBeenCalled();
      expect(service.createIdempotent).not.toHaveBeenCalled();
      expect(service.reset).not.toHaveBeenCalled();
      expect(service.remove).not.toHaveBeenCalled();
    });

    it.each(calls)('%s with a wrong internal token is 401', async (_n, call) => {
      const { controller, service } = build();
      await expect(
        Promise.resolve().then(() => call(controller, { 'x-internal-job-token': 'nope' }))
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(service.reset).not.toHaveBeenCalled();
      expect(service.remove).not.toHaveBeenCalled();
    });

    it.each(calls)('%s with only a tenant bearer token is 403', async (_n, call) => {
      const { controller, service } = build();
      await expect(
        Promise.resolve().then(() => call(controller, { authorization: 'Bearer tenant.jwt.here' }))
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(service.createIdempotent).not.toHaveBeenCalled();
      expect(service.remove).not.toHaveBeenCalled();
    });

    it.each(calls)('%s with no token configured on the server is 503', async (_n, call) => {
      const { controller } = build('');
      await expect(Promise.resolve().then(() => call(controller, ok))).rejects.toBeInstanceOf(
        ServiceUnavailableException
      );
    });
  });

  describe('create', () => {
    it('needs an Idempotency-Key (a double click must not make two demos)', async () => {
      const { controller, service } = build();
      await expect(controller.create(ok, {}, res())).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        controller.create({ ...ok, 'idempotency-key': '   ' }, {}, res())
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(service.createIdempotent).not.toHaveBeenCalled();
    });

    it('passes the key, the configured limit and the audit identity; 201 for a new demo', async () => {
      process.env.DEMO_TENANT_LIMIT = '7';
      const { controller, service } = build();
      const r = res();

      const out: any = await controller.create(
        { ...ok, 'idempotency-key': ' k1 ', 'x-operator': 'ana' },
        { name: 'X' },
        r
      );

      expect(service.createIdempotent).toHaveBeenCalledWith(
        { name: 'X', idempotencyKey: 'k1', maxDemos: 7 },
        { actorId: DEMO_ADMIN_ACTOR, operator: 'ana' }
      );
      expect(r.status).toHaveBeenCalledWith(201);
      expect(out).toMatchObject({ replayed: false, tenantId: ID });
    });

    it('a replay is 200 and carries the tenant view, not credentials', async () => {
      const { controller, service } = build();
      service.createIdempotent.mockResolvedValue({ replayed: true, tenant: { id: ID } });
      const r = res();

      const out: any = await controller.create({ ...ok, 'idempotency-key': 'k' }, {}, r);

      expect(r.status).toHaveBeenCalledWith(200);
      expect(out).toEqual({ replayed: true, tenant: { id: ID } });
    });
  });

  describe('seed guard of production', () => {
    it.each(['APP_ENV', 'NODE_ENV'])(
      'create and reset are refused when %s=production',
      async (v) => {
        process.env[v] = 'production';
        const { controller, service } = build();

        await expect(
          controller.create({ ...ok, 'idempotency-key': 'k' }, {}, res())
        ).rejects.toBeInstanceOf(ForbiddenException);
        await expect(controller.reset(ok, ID, res())).rejects.toBeInstanceOf(ForbiddenException);
        expect(service.createIdempotent).not.toHaveBeenCalled();
        expect(service.reset).not.toHaveBeenCalled();
      }
    );

    it('delete still works in production, so a demo can always be cleaned up', async () => {
      process.env.APP_ENV = 'production';
      const { controller, service } = build();

      await expect(controller.remove(ok, ID)).resolves.toEqual({ deleted: true });
      expect(service.remove).toHaveBeenCalledWith(ID, { actorId: DEMO_ADMIN_ACTOR });
    });
  });

  it('reset and delete pass the internal identity, never a tenant principal', async () => {
    const { controller, service } = build();

    await controller.reset({ ...ok, 'x-operator': 'o'.repeat(300) }, ID, res());
    await controller.remove(ok, ID);

    const resetAudit = service.reset.mock.calls[0][1].audit;
    expect(resetAudit.actorId).toBe(DEMO_ADMIN_ACTOR);
    expect(resetAudit.operator).toHaveLength(100);
    expect(service.remove.mock.calls[0][1].actorId).toBe(DEMO_ADMIN_ACTOR);
  });

  it('x-operator keeps only [a-zA-Z0-9._@ -]; anything else becomes an underscore', async () => {
    const { controller, service } = build();

    await controller.reset({ ...ok, 'x-operator': 'ana<script>\n"x"; drop--@a.test' }, ID, res());

    expect(service.reset.mock.calls[0][1].audit.operator).toBe('ana_script___x__ drop--@a.test');
  });

  it('create and reset answer Cache-Control: no-store (the body holds the one-time password)', async () => {
    const { controller } = build();
    const c = res();
    const r = res();

    await controller.create({ ...ok, 'idempotency-key': 'k' }, {}, c);
    await controller.reset(ok, ID, r);

    expect(c.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(r.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });

  describe('DEMO_TENANT_LIMIT', () => {
    it.each(['', '0', '-2', 'abc', '1.5', '501', '1e9', ' '])(
      'value %j stops create with 503 and creates nothing',
      async (bad) => {
        process.env.DEMO_TENANT_LIMIT = bad;
        const { controller, service } = build();

        await expect(
          controller.create({ ...ok, 'idempotency-key': 'k' }, {}, res())
        ).rejects.toBeInstanceOf(ServiceUnavailableException);
        expect(service.createIdempotent).not.toHaveBeenCalled();
      }
    );

    it('unset means the default of 25', async () => {
      delete process.env.DEMO_TENANT_LIMIT;
      const { controller, service } = build();
      await controller.create({ ...ok, 'idempotency-key': 'k' }, {}, res());
      expect(service.createIdempotent.mock.calls[0][0].maxDemos).toBe(25);
    });
  });
});

describe('demo config status', () => {
  // The only address in this repo is a reserved test domain.
  const ADDRESS = 'owner.name@mail.example.test';

  it('says only allowed/misconfigured: no letter, domain or TLD of the address', () => {
    const status = demoConfigStatus({ DEMO_MAIL_ALLOWLIST: ADDRESS });

    expect(status.mail).toEqual({ allowed: true, misconfigured: false });
    const json = JSON.stringify(status.mail);
    for (const part of ['owner', 'mail', 'example', 'test', '@', '***']) {
      expect(json).not.toContain(part);
    }
  });

  it('reports e-mail off when nothing is configured, and misconfigured for an unusable value', () => {
    expect(demoConfigStatus({}).mail).toEqual({ allowed: false, misconfigured: false });
    expect(demoConfigStatus({ DEMO_MAIL_ALLOWLIST: 'a@x.test, b@x.test' }).mail).toEqual({
      allowed: false,
      misconfigured: true,
    });
  });

  it('reports fiscal as blocked via the provider-mode endpoint', () => {
    expect(demoConfigStatus({}).fiscal).toEqual({
      blocked: true,
      reason: 'provider_mode_endpoint',
    });
  });

  it('limit: unset is the default, 1-500 is taken, anything else throws (status shows null)', () => {
    expect(demoTenantLimit(undefined)).toBe(25);
    expect(demoTenantLimit('3')).toBe(3);
    expect(demoTenantLimit('500')).toBe(500);
    for (const bad of ['', '0', '-2', '1.5', 'abc', '501', '1e9']) {
      expect(() => demoTenantLimit(bad)).toThrow(DemoLimitConfigError);
    }
    expect(demoConfigStatus({ DEMO_TENANT_LIMIT: '4' }).limit.max).toBe(4);
    expect(demoConfigStatus({ DEMO_TENANT_LIMIT: 'abc' }).limit.max).toBeNull();
  });
});

describe('DEMO_ADMIN_TOKEN length', () => {
  it('shorter than 32 characters or empty counts as not configured', () => {
    expect(usableDemoAdminToken(undefined)).toBe('');
    expect(usableDemoAdminToken('')).toBe('');
    expect(usableDemoAdminToken('x'.repeat(31))).toBe('');
    expect(usableDemoAdminToken('x'.repeat(32))).toBe('x'.repeat(32));
  });

  it('a controller holding a short token answers 503 even to the matching header', () => {
    const short = 'short-but-matching';
    const controller = new DemoTenantController({} as any, short);
    expect(() => controller.list({ 'x-internal-job-token': short })).toThrow(
      ServiceUnavailableException
    );
  });
});
