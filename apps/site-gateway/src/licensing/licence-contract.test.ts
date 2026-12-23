import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, describe, it, vi } from 'vitest';
import { EMPTY_MEMORY, type KeySet, type LicenseEvaluation } from '@platform/licensing';
import { runLicenseContract } from '@platform/licensing/contract';
import { runMigrations } from '../database/migrate.js';
import { LicenceStore } from './licence-store.js';
import { LicenceManager } from './licence-manager.js';

/**
 * The kit's licence contract (@platform/licensing 0.9.2, "local clock contract") run against the
 * gateway's real path: LicenceManager over LicenceStore over a SQLite FILE. Without options the
 * contract only checks the installed library; with them it fails a gateway that keeps the clock
 * watermark in RAM, drops `highestNow` when it saves, or merges it by the larger value.
 *
 *  - evaluate: puts the contract's licence into the store the way activation/refresh would, then
 *    asks the real manager (`LicenceManager.evaluate`, which loads the stored memory, calls
 *    evaluateLicense and saves the memory it gets back). Nothing here calls evaluateLicense or
 *    builds a memory by hand.
 *  - restart: closes the database and the manager and reopens the SAME file, so the next
 *    evaluation can only read what was persisted.
 *  - reset: a brand-new database file, so no case inherits another's memory or licence.
 */

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;

let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'licence-contract-'));
let db: Database.Database | null = null;
let manager: LicenceManager | null = null;
let store: LicenceStore | null = null;
let nowMs = 0;

function open(): Database.Database {
  db = new Database(path.join(dir, 'site-gateway.db'));
  runMigrations(db);
  return db;
}

function close(): void {
  manager = null;
  store = null;
  db?.close();
  db = null;
}

afterAll(() => {
  close();
  fs.rmSync(dir, { recursive: true, force: true });
});

runLicenseContract(
  { describe, it },
  {
    async reset() {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'licence-contract-'));
    },
    async restart() {
      close();
    },
    async evaluate({ envelope, installationId, keySet, now }) {
      nowMs = now.getTime();
      if (!db) open();
      if (!store || !manager) {
        store = new LicenceStore(db!, dir);
        if (!store.getInstallationId()) {
          store.saveActivation({
            installationId,
            envelope: envelope as any,
            keySet: keySet as KeySet,
            keyChain: [],
            memory: { ...EMPTY_MEMORY },
            at: now.toISOString(),
          });
        }
        manager = new LicenceManager({
          store,
          client: null,
          rootKeySet: keySet as KeySet,
          logger,
          version: '1.4.0',
          now: () => new Date(nowMs),
        });
      }
      // A renewed licence arrives like a refresh would deliver it; the stored memory is kept.
      if (!store.saveLicence(envelope as any, { ...EMPTY_MEMORY })) {
        throw new Error('contract setup: the store refused the licence as stale');
      }
      const snapshot = manager.evaluate();
      // The contract reads `state` and, for INVALID, `reason`; the manager's snapshot has both.
      return (snapshot.state === 'INVALID'
        ? { state: 'INVALID', reason: snapshot.reason }
        : { state: snapshot.state }) as unknown as LicenseEvaluation;
    },
  }
);
