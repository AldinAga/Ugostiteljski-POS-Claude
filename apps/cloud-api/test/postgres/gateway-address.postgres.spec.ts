import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { LocateService } from '../../src/modules/onboarding/locate.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real SQL on purpose: "only this restaurant's gateway" is a tenant predicate, and a hand-rolled
 * fake DB cannot evaluate it, so a mocked test would stay green with the predicate deleted.
 */
describe('gateway-address is tenant scoped (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: LocateService;

  async function makeTenant(
    label: string,
    gateway: { lanUrls: string[] | null; status?: 'active' | 'revoked'; seenAgoMs?: number } | null
  ) {
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, ${label}, ${label + '-' + tenantId})`
    );
    if (gateway) {
      const seen = new Date(Date.now() - (gateway.seenAgoMs ?? 1000));
      await db.execute(
        sql`insert into devices (id, tenant_id, device_type, name, credential_hash, lan_urls, status, last_seen_at)
            values (${randomUUID()}, ${tenantId}, 'site_gateway', 'Gateway', ${'c'.repeat(64)},
                    ${gateway.lanUrls ? JSON.stringify(gateway.lanUrls) : null}::jsonb,
                    ${gateway.status ?? 'active'}, ${seen})`
      );
    }
    return tenantId;
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new LocateService(db as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it("answers the caller's own gateway origin and never another tenant's", async () => {
    const a = await makeTenant('Alfa', { lanUrls: ['http://192.168.1.50:3100'] });
    const b = await makeTenant('Beta', { lanUrls: ['http://192.168.7.7:3100'] });

    await expect(service.gatewayAddress(a)).resolves.toEqual({ url: 'http://192.168.1.50:3100' });
    await expect(service.gatewayAddress(b)).resolves.toEqual({ url: 'http://192.168.7.7:3100' });
  });

  it('a tenant without a gateway gets null, even though another tenant has one', async () => {
    await makeTenant('Gama', { lanUrls: ['http://192.168.9.9:3100'] });
    const none = await makeTenant('Delta', null);

    await expect(service.gatewayAddress(none)).resolves.toEqual({ url: null });
  });

  it('a revoked gateway, a gateway without a stored address and an empty tenant id give null', async () => {
    const revoked = await makeTenant('Revoked', {
      lanUrls: ['http://192.168.2.2:3100'],
      status: 'revoked',
    });
    const blank = await makeTenant('Blank', { lanUrls: null });

    await expect(service.gatewayAddress(revoked)).resolves.toEqual({ url: null });
    await expect(service.gatewayAddress(blank)).resolves.toEqual({ url: null });
    await expect(service.gatewayAddress('')).resolves.toEqual({ url: null });
  });

  it('skips a stored address that fails the start-page rule and keeps only the origin', async () => {
    const t = await makeTenant('Mixed', {
      lanUrls: ['http://evil.example.com', 'http://10.0.0.2:3100/kasa/?x=1'],
    });
    const onlyBad = await makeTenant('Bad', { lanUrls: ['http://8.8.8.8:3100'] });

    await expect(service.gatewayAddress(t)).resolves.toEqual({ url: 'http://10.0.0.2:3100' });
    await expect(service.gatewayAddress(onlyBad)).resolves.toEqual({ url: null });
  });
});
