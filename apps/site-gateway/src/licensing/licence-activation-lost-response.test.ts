import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { ParentDouble } from '../test-support/parent-double.js';
import { LicenceStore, INSTALLATION_KEY_FILENAME } from './licence-store.js';
import { LicenceClient } from './licence-client.js';
import { LicenceManager } from './licence-manager.js';

/**
 * The 26 December trial: the parent spent the activation code, the answer never reached the
 * gateway, and the retry was refused (409). The gateway must keep the code and its own key and ask
 * again with exactly those; the parent answers the same code with the same public key by replaying
 * the installation. A different key still gets the 409.
 */

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
let dataDir: string;
let db: Database.Database;
let double: ParentDouble;
/** While on, the parent processes POST /v1/installations/activate but the answer is lost. */
let loseAnswer: boolean;
const now = () => new Date('2026-10-13T10:00:00.000Z');

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'licence-lost-'));
  db = new Database(path.join(dataDir, 'site-gateway.db'));
  runMigrations(db);
  double = new ParentDouble(now());
  double.now = now;
  loseAnswer = false;
});
afterEach(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const fetchImpl = (async (input: any, init?: any) => {
  const answer = await double.fetch(input, init);
  if (loseAnswer && new URL(String(input)).pathname === '/v1/installations/activate') {
    throw new TypeError('fetch failed'); // the parent acted, the gateway never saw the answer
  }
  return answer;
}) as typeof fetch;

function gateway() {
  const store = new LicenceStore(db, dataDir);
  const client = new LicenceClient({ baseUrl: double.baseUrl, fetchImpl, now });
  const licence = new LicenceManager({
    store,
    client,
    rootKeySet: double.rootKeySet(),
    logger,
    version: '1.4.0',
    now,
  });
  return { store, licence };
}
const secretFile = () =>
  JSON.parse(fs.readFileSync(path.join(dataDir, INSTALLATION_KEY_FILENAME), 'utf8'));

describe('an activation whose answer was lost', () => {
  it('keeps the code and the key, and offers a retry', async () => {
    const g = gateway();
    const code = double.issueActivationCode();
    loseAnswer = true;

    const outcome = await g.licence.activate(code);

    expect(outcome).toMatchObject({ ok: false, retryable: true });
    expect(double.activationCodes.get(code)?.used).toBe(true); // the parent did act
    expect(g.store.getInstallationId()).toBeNull();
    const secret = secretFile();
    expect(secret.pendingActivationCode).toBe(code);
    expect(double.installations.size).toBe(1);
    expect([...double.installations.values()][0].publicKey).toBe(secret.publicKey);
  });

  it('is completed by the retry with the same code and key: the same installation, a licence, no second one', async () => {
    const g = gateway();
    const code = double.issueActivationCode();
    loseAnswer = true;
    await g.licence.activate(code);
    const keyBefore = secretFile().publicKey;

    loseAnswer = false;
    await g.licence.retryPendingActivation();

    expect(double.installations.size).toBe(1);
    const [inst] = [...double.installations.values()];
    expect(g.store.getInstallationId()).toBe(inst.id);
    expect(secretFile().publicKey).toBe(keyBefore);
    expect(secretFile().pendingActivationCode ?? null).toBeNull();
    expect(g.licence.evaluate().state).toBe('VALID');
    // The first answer was 201 (lost), the replay is 200: the client takes any 2xx.
    const activations = double.calls.filter((c) => c.path === '/v1/installations/activate');
    expect(activations.map((c) => c.status)).toEqual([201, 200]);
  });

  it('a different public key still gets the 409: the replay is not a way to take over a spent code', async () => {
    const first = gateway();
    const code = double.issueActivationCode();
    loseAnswer = true;
    await first.licence.activate(code);
    loseAnswer = false;

    // Another gateway (its own database and key) tries the same code.
    const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'licence-lost-other-'));
    const otherDb = new Database(path.join(otherDir, 'site-gateway.db'));
    runMigrations(otherDb);
    try {
      const store = new LicenceStore(otherDb, otherDir);
      const other = new LicenceManager({
        store,
        client: new LicenceClient({ baseUrl: double.baseUrl, fetchImpl, now }),
        rootKeySet: double.rootKeySet(),
        logger,
        version: '1.4.0',
        now,
      });
      const outcome = await other.activate(code);
      expect(outcome).toMatchObject({ ok: false, retryable: false });
      expect(store.getInstallationId()).toBeNull();
    } finally {
      otherDb.close();
      fs.rmSync(otherDir, { recursive: true, force: true });
    }
    expect(double.installations.size).toBe(1);
  });

  it('if the parent refuses the retry as used (a different gateway got there first), the refusal is recorded for the operator and the code is dropped', async () => {
    const g = gateway();
    const code = double.issueActivationCode();
    loseAnswer = true;
    await g.licence.activate(code);

    // The parent no longer knows this key for the code (e.g. the 72 h replay window passed).
    double.activationCodes.get(code)!.publicKey = 'other-key';
    loseAnswer = false;
    await g.licence.retryPendingActivation();

    expect(g.store.getInstallationId()).toBeNull();
    expect(g.store.getRecord().activationError).toMatch(/iskorišćen/);
    expect(secretFile().pendingActivationCode ?? null).toBeNull();
  });
});
