import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { hashCode } from '@platform/onboarding/pairing/node';
import {
  runGrantStoreConformance,
  type ConformanceHarness,
} from '@platform/onboarding/pairing/conformance';
import * as schema from '../../src/database/schema';
import { DrizzleGrantStore, toGrant } from '../../src/modules/devices/drizzle-grant-store';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * The shared claim contract (@platform/onboarding SPEC sections 7 and 8) against POS's own
 * device_pairing_codes table. Real SQL, real server: the suite includes the race of two claims of
 * one code, which only a database that arbitrates concurrent transactions can answer, so the
 * whole file refuses the single-connection PGlite tier instead of passing there for nothing.
 */
let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

beforeAll(async () => {
  db = await getPostgresTestDb();
  requireRealConcurrency();
});

afterAll(async () => {
  await closePostgresTestDb();
});

async function insertTenant(): Promise<string> {
  const id = randomUUID();
  await db.execute(
    sql`insert into tenants (id, name, slug) values (${id}, 'Conformance', ${'gsc-' + id})`
  );
  return id;
}

async function insertDevice(tenantId: string, deviceType: string): Promise<string> {
  const id = randomUUID();
  await db.execute(
    sql`insert into devices (id, tenant_id, device_type, name, credential_hash)
        values (${id}, ${tenantId}, ${deviceType}::device_type, 'Conformance', ${'c'.repeat(64)})`
  );
  return id;
}

/**
 * Every id the suite uses is a real row: the columns are uuids with foreign keys, so an invented
 * id would be a driver error (22P02, 23503) instead of the contract answer under test.
 */
async function make(): Promise<ConformanceHarness> {
  const tenantId = await insertTenant();
  const otherTenantId = await insertTenant();
  const gatewayId = await insertDevice(tenantId, 'site_gateway');
  const otherGatewayId = await insertDevice(otherTenantId, 'site_gateway');
  const claimedDeviceId = await insertDevice(tenantId, 'backoffice_terminal');
  const grantIds = Array.from({ length: 25 }, () => randomUUID());

  return {
    store: new DrizzleGrantStore(db),
    ids: {
      tenantId,
      otherTenantId,
      gatewayId,
      otherGatewayId,
      claimedDeviceId,
      grantId: (i) => grantIds[i],
    },
    async seed(g) {
      const codeHash = hashCode(g.code);
      // The suite reuses its codes in every harness, and code_hash is unique across the table
      // (the database outlives one harness, and on a real server one run). A code belongs to the
      // harness that seeds it last, so an earlier harness's row with that code goes first.
      await db
        .delete(schema.devicePairingCodes)
        .where(eq(schema.devicePairingCodes.codeHash, codeHash));
      await db.insert(schema.devicePairingCodes).values({
        id: g.id!,
        tenantId: g.tenantId!,
        locationId: g.locationId ?? null,
        // Any type the public redeem mints a credentialed device for.
        deviceType:
          (g.deviceType as schema.DevicePairingCode['deviceType']) ?? 'backoffice_terminal',
        codeHash,
        authorityDeviceId: g.authority?.kind === 'local' ? g.authority.deviceId : null,
        kitchenStationId: g.stationId ?? null,
        displayName: g.displayName ?? null,
        expiresAt: g.expiresAt!,
        redeemedAt: g.claimedAt ?? null,
        redeemedDeviceId: g.claimedDeviceId ?? null,
      });
    },
    async read(id) {
      const [row] = await db
        .select()
        .from(schema.devicePairingCodes)
        .where(eq(schema.devicePairingCodes.id, id));
      return toGrant(row);
    },
  };
}

runGrantStoreConformance(make, { concurrency: true });
