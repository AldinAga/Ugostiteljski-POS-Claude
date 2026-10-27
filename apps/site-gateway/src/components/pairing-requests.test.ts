import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { sha256Hex } from '../core/device-auth.js';
import {
  PAIRING_REQUEST_TTL_MS,
  PairingRequestStore,
  type ApprovedOutcome,
} from './pairing-requests.js';

/**
 * A new till or kitchen screen asks this gateway to be approved. The store is the gateway's half
 * of that conversation: it holds the request, the digest of the secret the device polls with,
 * and (in memory only) the one-time credential once the owner approves.
 */

describe('PairingRequestStore', () => {
  let db: Database.Database;
  let clock: number;
  const now = () => clock;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    clock = Date.parse('2026-10-28T10:00:00.000Z');
  });

  afterEach(() => db.close());

  const created = (store: PairingRequestStore, deviceType: 'pos' | 'kds' = 'pos') => {
    const out = store.create({ deviceType, clientIp: '192.168.1.20' });
    if ('error' in out) throw new Error(`unexpected ${out.error}`);
    return out;
  };
  const row = (id: string) =>
    db.prepare('SELECT * FROM pairing_request WHERE id = ?').get(id) as Record<string, unknown>;

  it('creates a request with a 6-digit verification number and a 64-hex secret', () => {
    const store = new PairingRequestStore(db, now);
    const out = created(store);
    expect(out.verificationCode).toMatch(/^[0-9]{6}$/);
    expect(out.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(out.expiresAt).toBe(new Date(clock + PAIRING_REQUEST_TTL_MS).toISOString());
    expect(PAIRING_REQUEST_TTL_MS).toBe(600_000);
  });

  it('stores only the digest of the secret, never the secret itself', () => {
    const store = new PairingRequestStore(db, now);
    const out = created(store);
    const stored = row(out.id);
    expect(stored.secret_hash).toBe(sha256Hex(out.secret));
    expect(stored.status).toBe('pending');
    expect(stored.client_ip).toBe('192.168.1.20');
    expect(JSON.stringify(stored)).not.toContain(out.secret);
  });

  it('suggests the next free name per device type, counting active local devices', () => {
    db.prepare(
      `INSERT INTO device (id, site_id, device_type, status) VALUES
         ('t1', 's', 'pos', 'active'), ('t2', 's', 'pos', 'revoked'), ('k1', 's', 'kds', 'active')`
    ).run();
    const store = new PairingRequestStore(db, now);
    expect(created(store, 'pos').suggestedName).toBe('Kasa 2');
    expect(created(store, 'kds').suggestedName).toBe('Kuhinjski ekran 2');
  });

  it('refuses the 6th pending request', () => {
    const store = new PairingRequestStore(db, now);
    for (let i = 0; i < 5; i++) created(store);
    expect(store.create({ deviceType: 'kds', clientIp: '192.168.1.21' })).toEqual({
      error: 'TOO_MANY_PENDING',
    });
  });

  it('never gives two pending requests the same verification number', () => {
    // The first two picks collide; the store must draw again rather than hand out a duplicate.
    const picks = [123456, 123456, 654321];
    const store = new PairingRequestStore(db, now, () => picks.shift()!);
    const a = created(store);
    const b = created(store);
    expect(a.verificationCode).toBe('123456');
    expect(b.verificationCode).toBe('654321');
    expect(picks).toHaveLength(0);
  });

  it('zero-pads a small verification number to six digits', () => {
    const store = new PairingRequestStore(db, now, () => 42);
    expect(created(store).verificationCode).toBe('000042');
  });

  it('finds a request with the right secret and refuses a wrong or missing one', () => {
    const store = new PairingRequestStore(db, now);
    const out = created(store);
    expect(store.findForDevice(out.id, out.secret)?.id).toBe(out.id);
    expect(store.findForDevice(out.id, 'f'.repeat(64))).toBeNull();
    expect(store.findForDevice(out.id, '')).toBeNull();
    expect(store.findForDevice('no-such-id', out.secret)).toBeNull();
  });

  it('expireOld flips a request older than 10 minutes to expired and frees its slot', () => {
    const store = new PairingRequestStore(db, now);
    const first = created(store);
    clock += 60_000;
    for (let i = 0; i < 4; i++) created(store);
    expect('error' in store.create({ deviceType: 'pos', clientIp: '192.168.1.20' })).toBe(true);

    clock = Date.parse('2026-10-28T10:00:00.000Z') + PAIRING_REQUEST_TTL_MS;
    expect(store.expireOld()).toBe(1);
    expect(row(first.id).status).toBe('expired');
    expect(store.listPending()).toHaveLength(4);
    expect('error' in store.create({ deviceType: 'pos', clientIp: '192.168.1.20' })).toBe(false);
  });

  it('does not count a request past its expiry as pending even before expireOld runs', () => {
    const store = new PairingRequestStore(db, now);
    created(store);
    clock += PAIRING_REQUEST_TTL_MS;
    expect(store.listPending()).toHaveLength(0);
    expect(store.listUnrelayed()).toHaveLength(0);
  });

  it('markApproved wins only on a pending row', () => {
    const store = new PairingRequestStore(db, now);
    const a = created(store);
    const b = created(store);
    expect(store.markRejected(a.id)).toBe(true);
    expect(store.markApproved(a.id, 'term-1')).toBe(false);
    expect(row(a.id).status).toBe('rejected');
    expect(row(a.id).terminal_device_id).toBeNull();

    expect(store.markApproved(b.id, 'term-2')).toBe(true);
    expect(store.markApproved(b.id, 'term-3')).toBe(false);
    expect(row(b.id).terminal_device_id).toBe('term-2');
    expect(row(b.id).decided_at).toBe(new Date(clock).toISOString());
  });

  it('markApproved refuses a request that has already run out of time', () => {
    const store = new PairingRequestStore(db, now);
    const a = created(store);
    clock += PAIRING_REQUEST_TTL_MS;
    expect(store.markApproved(a.id, 'term-1')).toBe(false);
  });

  it('markRejected and markCollected each win once, from the expected status only', () => {
    const store = new PairingRequestStore(db, now);
    const a = created(store);
    expect(store.markCollected(a.id)).toBe(false);
    expect(store.markRejected(a.id)).toBe(true);
    expect(store.markRejected(a.id)).toBe(false);

    const b = created(store);
    store.markApproved(b.id, 'term-1');
    expect(store.markRejected(b.id)).toBe(false);
    expect(store.markCollected(b.id)).toBe(true);
    expect(store.markCollected(b.id)).toBe(false);
    expect(row(b.id).status).toBe('collected');
  });

  it('listUnrelayed returns pending requests until they are marked relayed', () => {
    const store = new PairingRequestStore(db, now);
    const a = created(store);
    const b = created(store);
    expect(store.listUnrelayed().map((r) => r.id)).toEqual([a.id, b.id]);
    store.markRelayed(a.id);
    expect(store.listUnrelayed().map((r) => r.id)).toEqual([b.id]);
    expect(row(a.id).relayed_at).toBe(new Date(clock).toISOString());
    // Relayed is not decided: the request is still waiting for the owner.
    expect(store.listPending().map((r) => r.id)).toEqual([a.id, b.id]);
  });

  it('holds the approved outcome in memory once and never in SQLite', () => {
    const store = new PairingRequestStore(db, now);
    const a = created(store);
    store.markApproved(a.id, 'term-1');
    const outcome: ApprovedOutcome = {
      device: {
        id: 'term-1',
        siteId: 'site',
        name: 'Kasa 1',
        tenantId: 't',
        locationId: 'l',
        status: 'active',
        createdAt: 'x',
        updatedAt: 'x',
      },
      credential: 'c'.repeat(64),
      deviceType: 'pos',
      kitchenStationId: null,
      locatorToken: 'd'.repeat(64),
    };
    store.attachOutcome(a.id, outcome);
    expect(JSON.stringify(row(a.id))).not.toContain(outcome.credential);
    expect(store.takeOutcome(a.id)).toEqual(outcome);
    expect(store.takeOutcome(a.id)).toBeNull();
  });
});
