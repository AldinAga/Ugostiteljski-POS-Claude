import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Migration 0041: a device row may now carry no credential of its own, but only when it is a
 * child of a gateway (the gateway vouches for it). A parentless row without a credential would
 * be an unauthenticatable device that still looks registered, so the database refuses it.
 */
describe('device grants schema (0041)', () => {
  const tenant = randomUUID();
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  async function insertDevice(opts: {
    id?: string;
    hash: string | null;
    parent: string | null;
  }): Promise<string> {
    const id = opts.id ?? randomUUID();
    await db.execute(sql`
      insert into devices (id, tenant_id, device_type, name, credential_hash, parent_device_id)
      values (${id}, ${tenant}, 'pos', 'Kasa', ${opts.hash}, ${opts.parent})`);
    return id;
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenant}, 'Grants', ${'grants-' + tenant})`
    );
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('the check constraint refuses a parentless row without credential', async () => {
    // drizzle wraps the driver error, so the constraint name is on .cause, not on .message.
    const err: any = await insertDevice({ hash: null, parent: null }).then(
      () => null,
      (e) => e
    );
    expect(err).not.toBeNull();
    expect(`${err.message} ${err.cause?.message ?? ''}`).toMatch(
      /devices_credential_or_parent_chk|check constraint/i
    );
  });

  it('accepts a credentialed root device and a credential-less child of a gateway', async () => {
    const gateway = await insertDevice({ hash: 'a'.repeat(64), parent: null });
    await expect(insertDevice({ hash: null, parent: gateway })).resolves.toEqual(
      expect.any(String)
    );
  });

  it('new columns have their defaults', async () => {
    const id = await insertDevice({ hash: 'b'.repeat(64), parent: null });
    const res: any = await db.execute(
      sql`select paired_offline, legacy_terminal_count, locator_hash, lan_urls, kitchen_station_id, gateway_seen_at
          from devices where id = ${id}`
    );
    expect(res.rows[0]).toMatchObject({
      paired_offline: false,
      legacy_terminal_count: 0,
      locator_hash: null,
      lan_urls: null,
      kitchen_station_id: null,
      gateway_seen_at: null,
    });
  });

  it('pairing codes carry the grant columns and gateway_announcements exists', async () => {
    const res: any = await db.execute(sql`
      select column_name from information_schema.columns
      where table_name = 'device_pairing_codes'
        and column_name in ('authority_device_id','kitchen_station_id','display_name')`);
    expect(res.rows.map((r: any) => r.column_name).sort()).toEqual([
      'authority_device_id',
      'display_name',
      'kitchen_station_id',
    ]);
    const ann: any = await db.execute(sql`
      select column_name from information_schema.columns where table_name = 'gateway_announcements'`);
    expect(ann.rows.map((r: any) => r.column_name).sort()).toEqual([
      'announce_id',
      // 0049: the claim code an unlinked gateway shows and who claimed it.
      'claim_code_hash',
      'claim_expires_at',
      'claimed_at',
      'claimed_by',
      'claimed_location_id',
      'claimed_tenant_id',
      'first_seen_at',
      'hostname',
      'lan_urls',
      'last_seen_at',
      'public_ip',
      'secret_hash',
    ]);
  });
});
