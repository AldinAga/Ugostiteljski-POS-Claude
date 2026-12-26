import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AuthTokenService } from './auth-token.service';
import { WsTicketRedisClient, WsTicketStore } from './ws-ticket.store';

class FakeRedis implements WsTicketRedisClient {
  readonly values = new Map<string, string>();

  async set(key: string, value: string): Promise<'OK'> {
    this.values.set(key, value);
    return 'OK';
  }

  async getdel(key: string): Promise<string | null> {
    const value = this.values.get(key) ?? null;
    this.values.delete(key);
    return value;
  }
}

describe('WsTicketStore', () => {
  it('uses atomic GETDEL semantics: exactly one concurrent consumption succeeds', async () => {
    const redis = new FakeRedis();
    const store = new WsTicketStore(new ConfigService({ appEnv: 'production' }), redis);
    await store.register('ticket-jti', 30);

    const results = await Promise.all([store.consume('ticket-jti'), store.consume('ticket-jti')]);
    expect(results.sort()).toEqual([false, true]);
    expect(await store.consume('never-issued')).toBe(false);
  });

  it('rejects a ticket after simulated Redis data loss', async () => {
    const redis = new FakeRedis();
    const store = new WsTicketStore(new ConfigService({ appEnv: 'production' }), redis);
    await store.register('ticket-jti', 30);
    redis.values.clear();
    expect(await store.consume('ticket-jti')).toBe(false);
  });

  it('fails closed for issuance and consumption when Redis is unavailable outside dev/test', async () => {
    const unavailable: WsTicketRedisClient = {
      set: jest.fn().mockRejectedValue(new Error('redis down')),
      getdel: jest.fn().mockRejectedValue(new Error('redis down')),
    };
    const store = new WsTicketStore(new ConfigService({ appEnv: 'production' }), unavailable);
    await expect(store.register('ticket-jti', 30)).rejects.toBeInstanceOf(
      ServiceUnavailableException
    );
    await expect(store.consume('ticket-jti')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('permits the in-memory adapter only in development/test', async () => {
    const testStore = new WsTicketStore(new ConfigService({ appEnv: 'test' }), null);
    await testStore.register('ticket-jti', 30);
    expect(await testStore.consume('ticket-jti')).toBe(true);
    expect(await testStore.consume('ticket-jti')).toBe(false);

    const productionStore = new WsTicketStore(new ConfigService({ appEnv: 'production' }), null);
    await expect(productionStore.register('ticket-jti', 30)).rejects.toBeInstanceOf(
      ServiceUnavailableException
    );
    await expect(productionStore.consume('ticket-jti')).rejects.toBeInstanceOf(
      ServiceUnavailableException
    );
  });
});

describe('WebSocket token transition matrix', () => {
  let jwt: JwtService;
  let service: AuthTokenService;

  beforeEach(() => {
    jwt = new JwtService({ secret: 'test-secret-do-not-use-in-prod' });
    const store = new WsTicketStore(new ConfigService({ appEnv: 'test' }), null);
    service = new AuthTokenService(jwt, store);
  });

  it('accepts legacy untyped access, typed access, and typed one-use tickets on WS', async () => {
    const legacy = jwt.sign({ employeeId: 'emp-1', tenantId: 'tenant-1' });
    const access = service.issueAccessToken('emp-1', 'tenant-1').token;
    const { ticket } = await service.issueWsTicket('emp-1', 'tenant-1');

    await expect(service.verifyWebSocketToken(legacy)).resolves.toMatchObject({
      tokenType: 'access',
      legacy: true,
    });
    await expect(service.verifyWebSocketToken(access)).resolves.toMatchObject({
      tokenType: 'access',
    });
    await expect(service.verifyWebSocketToken(ticket)).resolves.toMatchObject({
      tokenType: 'ws-ticket',
      iat: expect.any(Number),
    });
    await expect(service.verifyWebSocketToken(ticket)).resolves.toBeNull();
  });

  it('cross-rejects access, ws-ticket, and mfa-pending token types', async () => {
    const access = service.issueAccessToken('emp-1', 'tenant-1').token;
    const { ticket } = await service.issueWsTicket('emp-1', 'tenant-1');
    const pending = jwt.sign({
      employeeId: 'emp-1',
      tenantId: 'tenant-1',
      tokenType: 'mfa-pending',
      jti: 'pending-jti',
    });

    expect(service.verifyAccessToken(ticket)).toBeNull();
    expect(service.verifyAccessToken(pending)).toBeNull();
    await expect(service.verifyWsTicket(access)).resolves.toBeNull();
    await expect(service.verifyWsTicket(pending)).resolves.toBeNull();
    await expect(service.verifyWebSocketToken(pending)).resolves.toBeNull();
  });
});
