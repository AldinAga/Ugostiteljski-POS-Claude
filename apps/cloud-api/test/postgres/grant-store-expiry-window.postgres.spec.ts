import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { generatePairingCode } from '@pos/contracts';
import { hashCode } from '@platform/onboarding/pairing/node';
import * as schema from '../../src/database/schema';
import { DeviceService } from '../../src/modules/devices/device.service';
import { DrizzleGrantStore } from '../../src/modules/devices/drizzle-grant-store';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * A code that expires between the claim's first read and its UPDATE. The read already refuses a
 * code that is expired when it looks, so only a row that changes in between reaches the UPDATE's
 * own `expires_at > now`. These tests make that happen deterministically: the database handle
 * they pass in moves expires_at into the past, inside the claim's own transaction, at the moment
 * the claim inserts its device (after the read, before the UPDATE). Without the predicate in the
 * UPDATE the claim would succeed; without the re-check after a missed UPDATE it would say "used".
 * No concurrency is involved, so the PGlite tier runs this too.
 */
let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

beforeAll(async () => {
  db = await getPostgresTestDb();
});

afterAll(async () => {
  await closePostgresTestDb();
});

/** The real database, except that a device insert first expires the given code, in the same tx. */
function expiringBeforeUpdate(codeId: string): any {
  return {
    transaction: (cb: (tx: any) => Promise<unknown>) =>
      db.transaction((tx) =>
        cb(
          new Proxy(tx, {
            get(target: any, prop) {
              if (prop !== 'insert') return target[prop];
              return (table: unknown) => {
                if (table !== schema.devices) return target.insert(table);
                // Expire first, then hand back the real builder: .values().returning() runs after.
                const expire = target
                  .update(schema.devicePairingCodes)
                  .set({ expiresAt: new Date(Date.now() - 60_000) })
                  .where(eq(schema.devicePairingCodes.id, codeId));
                const builder = target.insert(table);
                return {
                  values: (v: unknown) => ({
                    returning: async () => {
                      await expire;
                      return builder.values(v).returning();
                    },
                  }),
                };
              };
            },
          })
        )
      ),
    // DeviceService reads names etc. through these after the claim; not reached on a refusal.
    select: (...a: unknown[]) => (db as any).select(...a),
  };
}

async function liveCode(): Promise<{ tenantId: string; codeId: string; code: string }> {
  const tenantId = randomUUID();
  await db.execute(
    sql`insert into tenants (id, name, slug) values (${tenantId}, 'Window', ${'gsw-' + tenantId})`
  );
  const codeId = randomUUID();
  // Random per run: the database outlives one run and code_hash is unique.
  const code = generatePairingCode();
  await db.insert(schema.devicePairingCodes).values({
    id: codeId,
    tenantId,
    deviceType: 'backoffice_terminal',
    codeHash: hashCode(code),
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
  });
  return { tenantId, codeId, code };
}

async function deviceCount(tenantId: string): Promise<number> {
  const r: any = await db.execute(
    sql`select count(*)::int as n from devices where tenant_id = ${tenantId}`
  );
  return r.rows[0].n;
}

describe('a code that expires between the claim read and its UPDATE', () => {
  it('is refused as expired by the UPDATE itself, and mints nothing', async () => {
    const { tenantId, codeId, code } = await liveCode();
    const store = new DrizzleGrantStore(expiringBeforeUpdate(codeId));

    const outcome = await store.claimForDevice(hashCode(code), { kind: 'cloud' }, new Date(), {
      device: { name: 'Kasa' },
    });

    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.reason).toBe('expired');
    const [row] = await db
      .select()
      .from(schema.devicePairingCodes)
      .where(eq(schema.devicePairingCodes.id, codeId));
    expect(row.redeemedAt).toBeNull();
    expect(row.redeemedDeviceId).toBeNull();
    expect(await deviceCount(tenantId)).toBe(0);
  });

  it("the redeem route answers it with POS's expired-code error", async () => {
    const { codeId, code } = await liveCode();
    const service = new DeviceService(expiringBeforeUpdate(codeId));

    const err: any = await service.redeemPairingCode({ code, name: 'Kasa' }).then(
      () => null,
      (e) => e
    );

    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe('Pairing code has expired');
  });
});
