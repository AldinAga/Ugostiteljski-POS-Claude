import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { InboxProcessor, type LicenceSink } from './inbox-processor.js';
import { CentralAdminDouble } from '../test-support/central-admin-double.js';
import { LicenceStore } from '../licensing/licence-store.js';
import { LicenceClient } from '../licensing/licence-client.js';
import { LicenceManager } from '../licensing/licence-manager.js';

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

/**
 * A real activated LicenceManager against CentralAdminDouble, so the revision rules below are
 * the SDK's (signature, installation, monotonic revision), not a fake that was told the answer.
 */
async function activatedLicence(db: Database.Database, dataDir: string) {
  const double = new CentralAdminDouble();
  const store = new LicenceStore(db, dataDir);
  const licence = new LicenceManager({
    store,
    client: new LicenceClient({ baseUrl: double.baseUrl, fetchImpl: double.fetch }),
    rootKeySet: double.rootKeySet(),
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any,
    version: '1.0.0',
  });
  const outcome = await licence.activate(double.issueActivationCode());
  if (!outcome.ok) throw new Error(outcome.message);
  return { double, store, licence, installationId: store.getInstallationId()! };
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

  describe('licence revision handling (out-of-order / stale protection)', () => {
    let dataDir: string;
    beforeEach(() => {
      dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-licence-'));
    });
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    it('applies a fresh, authentic licence revision', async () => {
      const { double, store, licence, installationId } = await activatedLicence(db, dataDir);
      const processor = new InboxProcessor(db, logger, { licence });
      processor.enqueue({
        id: 'evt-rev-10',
        messageType: 'licence.envelope',
        source: 'cloud',
        payload: double.signFor(installationId, { modules: ['orders'] }, 10),
        revision: 10,
      });

      await processor.pollOnce();

      expect(store.getEnvelope()?.payload.revision).toBe(10);
      expect(getRow(db, 'evt-rev-10').processed_at).not.toBeNull();
    });

    it('does not corrupt state when an older revision arrives after a newer one (out-of-order delivery)', async () => {
      const { double, store, licence, installationId } = await activatedLicence(db, dataDir);
      const processor = new InboxProcessor(db, logger, { licence });

      processor.enqueue({
        id: 'evt-10',
        messageType: 'licence.envelope',
        source: 'cloud',
        payload: double.signFor(installationId, {}, 10),
        revision: 10,
      });
      await processor.pollOnce();
      expect(store.getEnvelope()?.payload.revision).toBe(10);

      // Revision 9 arrives late — authentic, but must NOT be applied over revision 10.
      processor.enqueue({
        id: 'evt-9',
        messageType: 'licence.envelope',
        source: 'cloud',
        payload: double.signFor(installationId, {}, 9),
        revision: 9,
      });
      await processor.pollOnce();

      expect(store.getEnvelope()?.payload.revision).toBe(10);
      expect(store.getMemory().highestRevision).toBe(10);
      // Still acknowledged — a legitimate stale duplicate, not a retryable error.
      expect(getRow(db, 'evt-9').processed_at).not.toBeNull();
    });

    it('rejects a tampered licence and does not apply it', async () => {
      const { double, store, licence, installationId } = await activatedLicence(db, dataDir);
      const forged = double.signFor(installationId, {}, 7);
      forged.payload.modules = [...forged.payload.modules, 'everything'];
      const processor = new InboxProcessor(db, logger, { licence });
      processor.enqueue({
        id: 'evt-bad-sig',
        messageType: 'licence.envelope',
        source: 'cloud',
        payload: forged,
        revision: 7,
      });

      await processor.pollOnce();

      expect(store.getEnvelope()?.payload.revision).toBe(1);
      // Rejected (not applied) but acknowledged — a permanently invalid message must not be
      // retried forever.
      expect(getRow(db, 'evt-bad-sig').processed_at).not.toBeNull();
    });
  });

  describe('retry semantics for genuine processing failures', () => {
    it('leaves the message unprocessed and increments retry_count when the handler throws', async () => {
      const licence: LicenceSink = {
        applyEnvelope: async () => {
          throw new Error('licence store unavailable');
        },
      };
      const processor = new InboxProcessor(db, logger, { licence });
      processor.enqueue({
        id: 'evt-1',
        messageType: 'licence.envelope',
        source: 'cloud',
        payload: {},
        revision: 1,
      });

      await processor.pollOnce();

      const row = getRow(db, 'evt-1');
      expect(row.processed_at).toBeNull();
      expect(row.retry_count).toBe(1);
      expect(row.last_error).toContain('licence store unavailable');
    });
  });
});
