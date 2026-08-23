import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { InboxProcessor, type EntitlementCacheLike } from './inbox-processor.js';
import type { SignedEntitlement } from './entitlement-cache.js';

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as any;
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

function getRow(db: Database.Database, id: string) {
  return db.prepare('SELECT * FROM inbox WHERE id = ?').get(id) as any;
}

function makeSignedEntitlement(revision: number): SignedEntitlement {
  return {
    payload: {
      tenant_id: 'tenant-1',
      subscription_id: 'sub-1',
      status: 'active',
      revision,
      valid_from: new Date().toISOString(),
      valid_until: new Date(Date.now() + 86400000).toISOString(),
      issued_at: new Date().toISOString(),
      features: [],
      locations_limit: null,
      users_limit: null,
      module_entitlements: [],
      nonce: `nonce-${revision}`,
      key_id: 'key-1',
    },
    signature: 'sig',
    issuerKeyId: 'key-1',
  };
}

describe('InboxProcessor', () => {
  let db: Database.Database;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    db = makeDb();
    logger = makeLogger();
  });

  afterEach(() => {
    db.close();
  });

  describe('enqueue (real, restart-durable dedup)', () => {
    it('inserts a new message', () => {
      const processor = new InboxProcessor(db, logger);
      const inserted = processor.enqueue({
        id: 'evt-1',
        messageType: 'unknown.type',
        source: 'cloud',
        payload: { a: 1 },
      });
      expect(inserted).toBe(true);
      expect(getRow(db, 'evt-1')).toBeDefined();
    });

    it('ignores a redelivery of the same event id — no in-memory cache needed, the PK does the work', () => {
      const processor = new InboxProcessor(db, logger);
      const first = processor.enqueue({
        id: 'evt-1',
        messageType: 'unknown.type',
        source: 'cloud',
        payload: { a: 1 },
      });
      const second = processor.enqueue({
        id: 'evt-1',
        messageType: 'unknown.type',
        source: 'cloud',
        payload: { a: 2 },
      });

      expect(first).toBe(true);
      expect(second).toBe(false);

      const count = db.prepare('SELECT COUNT(*) as c FROM inbox WHERE id = ?').get('evt-1') as {
        c: number;
      };
      expect(count.c).toBe(1);
      // First payload wins (INSERT OR IGNORE), confirming no silent overwrite either.
      expect(JSON.parse(getRow(db, 'evt-1').payload)).toEqual({ a: 1 });
    });

    it('dedup survives a fresh InboxProcessor instance (simulated restart)', () => {
      const first = new InboxProcessor(db, logger);
      first.enqueue({ id: 'evt-1', messageType: 'unknown.type', source: 'cloud', payload: {} });

      // A brand new instance (as happens after a Gateway process restart) shares no
      // in-memory state with `first`, yet still rejects the duplicate because the
      // dedup boundary is the SQLite PK, not a Set in the process.
      const second = new InboxProcessor(db, logger);
      const insertedAgain = second.enqueue({
        id: 'evt-1',
        messageType: 'unknown.type',
        source: 'cloud',
        payload: {},
      });
      expect(insertedAgain).toBe(false);
    });
  });

  describe('generic message processing', () => {
    it('marks an unhandled message type processed (acknowledged) without throwing', async () => {
      const processor = new InboxProcessor(db, logger);
      processor.enqueue({
        id: 'evt-1',
        messageType: 'some.future.type',
        source: 'cloud',
        payload: {},
      });

      await processor.pollOnce();

      const row = getRow(db, 'evt-1');
      expect(row.processed_at).not.toBeNull();
    });

    it('never marks a message processed twice (conditional UPDATE)', async () => {
      const processor = new InboxProcessor(db, logger);
      processor.enqueue({
        id: 'evt-1',
        messageType: 'some.future.type',
        source: 'cloud',
        payload: {},
      });

      await processor.pollOnce();
      const processedAtFirst = getRow(db, 'evt-1').processed_at;

      await processor.pollOnce(); // excluded by WHERE processed_at IS NULL on the 2nd pass
      expect(getRow(db, 'evt-1').processed_at).toBe(processedAtFirst);
    });
  });

  describe('entitlement revision handling (out-of-order / stale protection)', () => {
    function makeFakeEntitlementCache(
      initialRevision = 0
    ): EntitlementCacheLike & { stored: SignedEntitlement[] } {
      let lastActivated = initialRevision;
      const stored: SignedEntitlement[] = [];
      return {
        stored,
        verifySignature: () => ({ valid: true }),
        store: (signed: SignedEntitlement) => {
          stored.push(signed);
          if (signed.payload.revision > lastActivated) lastActivated = signed.payload.revision;
        },
        getLastActivatedRevision: () => lastActivated,
      };
    }

    it('applies a fresh entitlement revision', async () => {
      const cache = makeFakeEntitlementCache(0);
      const processor = new InboxProcessor(db, logger, { entitlementCache: cache });
      processor.enqueue({
        id: 'evt-rev-10',
        messageType: 'entitlement.revision',
        source: 'cloud',
        payload: makeSignedEntitlement(10),
        revision: 10,
      });

      await processor.pollOnce();

      expect(cache.stored).toHaveLength(1);
      expect(cache.stored[0].payload.revision).toBe(10);
      expect(getRow(db, 'evt-rev-10').processed_at).not.toBeNull();
    });

    it('does not corrupt state when an older revision arrives after a newer one was already applied (out-of-order delivery)', async () => {
      const cache = makeFakeEntitlementCache(0);
      const processor = new InboxProcessor(db, logger, { entitlementCache: cache });

      // Revision 10 arrives and is applied first.
      processor.enqueue({
        id: 'evt-10',
        messageType: 'entitlement.revision',
        source: 'cloud',
        payload: makeSignedEntitlement(10),
        revision: 10,
      });
      await processor.pollOnce();
      expect(cache.getLastActivatedRevision()).toBe(10);

      // Revision 9 arrives late (out of order) — must NOT be applied over revision 10.
      processor.enqueue({
        id: 'evt-9',
        messageType: 'entitlement.revision',
        source: 'cloud',
        payload: makeSignedEntitlement(9),
        revision: 9,
      });
      await processor.pollOnce();

      expect(cache.stored.map((s) => s.payload.revision)).toEqual([10]); // rev 9 never stored
      expect(cache.getLastActivatedRevision()).toBe(10); // unchanged
      // Still acknowledged (processed) — it's a legitimate stale duplicate, not a retryable error.
      expect(getRow(db, 'evt-9').processed_at).not.toBeNull();
    });

    it('rejects an entitlement message with an invalid signature and does not apply it', async () => {
      const cache: EntitlementCacheLike = {
        verifySignature: () => ({ valid: false, reason: 'INVALID_SIGNATURE' }),
        store: vi.fn(),
        getLastActivatedRevision: () => 0,
      };
      const processor = new InboxProcessor(db, logger, { entitlementCache: cache });
      processor.enqueue({
        id: 'evt-bad-sig',
        messageType: 'entitlement.revision',
        source: 'cloud',
        payload: makeSignedEntitlement(5),
        revision: 5,
      });

      await processor.pollOnce();

      expect(cache.store).not.toHaveBeenCalled();
      // Rejected (not applied) but still acknowledged — a permanently-invalid message
      // must not be retried forever.
      expect(getRow(db, 'evt-bad-sig').processed_at).not.toBeNull();
    });
  });

  describe('retry semantics for genuine processing failures', () => {
    it('leaves the message unprocessed and increments retry_count when the handler throws', async () => {
      const cache: EntitlementCacheLike = {
        verifySignature: () => {
          throw new Error('cache backend unavailable');
        },
        store: vi.fn(),
        getLastActivatedRevision: () => 0,
      };
      const processor = new InboxProcessor(db, logger, { entitlementCache: cache });
      processor.enqueue({
        id: 'evt-1',
        messageType: 'entitlement.revision',
        source: 'cloud',
        payload: makeSignedEntitlement(1),
        revision: 1,
      });

      await processor.pollOnce();

      const row = getRow(db, 'evt-1');
      expect(row.processed_at).toBeNull();
      expect(row.retry_count).toBe(1);
      expect(row.last_error).toContain('cache backend unavailable');
    });
  });
});
