import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { ParentDouble } from '../test-support/parent-double.js';
import { LicenceStore, INSTALLATION_KEY_FILENAME } from './licence-store.js';
import { LicenceClient } from './licence-client.js';
import { LicenceManager, parseRootKeySet } from './licence-manager.js';

/**
 * The production trial: activation spent the code, then the gateway threw "trusted.issued_at is
 * not a UTC ISO 8601 timestamp" and stored nothing. A pin the licensing package cannot read is now
 * refused before the parent is called, and nothing that fails after the answer may lose the
 * installation id.
 */

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
let dataDir: string;
let db: Database.Database;
let double: ParentDouble;
const now = () => new Date('2026-10-13T10:00:00.000Z');

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'licence-act-'));
  db = new Database(path.join(dataDir, 'site-gateway.db'));
  runMigrations(db);
  double = new ParentDouble(now());
  double.now = now;
});
afterEach(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function gateway(rootKeySet = double.rootKeySet()) {
  const store = new LicenceStore(db, dataDir);
  const client = new LicenceClient({ baseUrl: double.baseUrl, fetchImpl: double.fetch, now });
  const licence = new LicenceManager({ store, client, rootKeySet, logger, version: '1.4.0', now });
  return { store, licence };
}
const secretFile = () =>
  JSON.parse(fs.readFileSync(path.join(dataDir, INSTALLATION_KEY_FILENAME), 'utf8'));
const pin = (issuedAt: string) =>
  JSON.stringify({ issued_at: issuedAt, keys: double.rootKeySet().keys });

describe('a pin the licensing package cannot read', () => {
  it.each(['2026-10-12T10:00:00.123456789Z', '2026-10-12T10:00:00.1234Z'])(
    'parseRootKeySet refuses issued_at %s (more than 3 decimals)',
    (issuedAt) => {
      expect(() => parseRootKeySet(pin(issuedAt), now())).toThrow(/issued_at/);
    }
  );

  it('still accepts 0 and 3 decimals', () => {
    expect(parseRootKeySet(pin('2026-10-12T10:00:00Z'), now())).not.toBeNull();
    expect(parseRootKeySet(pin('2026-10-12T10:00:00.123Z'), now())).not.toBeNull();
  });

  it('refuses a key window with more than 3 decimals and a date that does not exist', () => {
    const keys = double.rootKeySet().keys.map((k) => ({
      ...k,
      active_from: '2026-10-11T10:00:00.123456789Z',
    }));
    expect(() =>
      parseRootKeySet(JSON.stringify({ issued_at: '2026-10-12T10:00:00Z', keys }), now())
    ).toThrow(/active_from/);
    expect(() => parseRootKeySet(pin('2026-02-30T10:00:00Z'), now())).toThrow(/issued_at/);
  });

  it('activate does not call the parent with one: the code stays unspent and pending', async () => {
    const bad = { ...double.rootKeySet(), issued_at: '2026-10-12T10:00:00.123456789Z' };
    const g = gateway(bad);
    const code = double.issueActivationCode();

    const outcome = await g.licence.activate(code);

    expect(outcome).toMatchObject({
      ok: false,
      retryable: true,
      message: expect.stringMatching(/CENTRAL_ADMIN_ROOT_KEYSET.*aktivacioni kod nije potrošen/s),
    });
    expect(double.calls).toHaveLength(0);
    expect(double.activationCodes.get(code)?.used).toBe(false);
    expect(secretFile().pendingActivationCode).toBe(code);
  });
});

describe('nothing after the parent answers may lose the installation', () => {
  it('an exception while reading the answer still stores the installation id, and the next refresh fetches the licence', async () => {
    const g = gateway();
    const code = double.issueActivationCode();
    vi.spyOn(g.licence as any, 'evaluateWith').mockImplementationOnce(() => {
      throw new Error('trusted.issued_at is not a UTC ISO 8601 timestamp');
    });

    const outcome = await g.licence.activate(code); // must not reject

    expect(outcome).toMatchObject({ ok: false, retryable: false });
    const [inst] = [...double.installations.values()];
    expect(double.activationCodes.get(code)?.used).toBe(true);
    expect(g.store.getInstallationId()).toBe(inst.id);
    expect(secretFile().pendingActivationCode ?? null).toBeNull();
    expect(g.store.getRecord().activationError).toMatch(/instalacija je zabeležena/);

    // Stored but not yet licensed: no licence is shown as valid before the refresh fetches it.
    expect(g.licence.evaluate().state).toBe('INVALID');

    await g.licence.refreshLicence();
    expect(g.licence.evaluate().state).toBe('VALID');
    expect(g.store.getEnvelope()?.payload.installation_id).toBe(inst.id);
  });

  it('when only clearing the pending code fails the id is stored, and no retry is offered', async () => {
    const g = gateway();
    const code = double.issueActivationCode();
    const write = g.store.writeSecret.bind(g.store);
    vi.spyOn(g.store, 'writeSecret').mockImplementation((secret: any) => {
      if (g.store.getInstallationId() !== null) throw new Error('EPERM');
      return write(secret);
    });

    const outcome = await g.licence.activate(code);

    expect(outcome).toMatchObject({
      ok: false,
      retryable: false,
      message: expect.stringMatching(/zabeležena/),
    });
    expect(outcome.ok === false && outcome.message).not.toMatch(/ponoviti isti kod/);
    expect(g.store.getInstallationId()).toBe([...double.installations.values()][0].id);
  });

  it('a failing disk write keeps the code and the key, and the same pair gets the same installation back', async () => {
    const g = gateway();
    const code = double.issueActivationCode();
    const save = vi.spyOn(g.store, 'saveActivation').mockImplementationOnce(() => {
      throw new Error('SQLITE_BUSY');
    });

    const first = await g.licence.activate(code);

    expect(first).toMatchObject({ ok: false, retryable: true });
    expect(g.store.getInstallationId()).toBeNull();
    const kept = secretFile();
    expect(kept.pendingActivationCode).toBe(code);

    save.mockRestore();
    await g.licence.retryPendingActivation();

    expect(double.installations.size).toBe(1); // the second call was a replay, not a new installation
    expect(secretFile().publicKey).toBe(kept.publicKey); // the same key, not a fresh pair
    expect(g.store.getInstallationId()).toBe([...double.installations.values()][0].id);
    expect(g.licence.evaluate().state).toBe('VALID');
  });

  it('a lost answer is retried with the same code and the same key', async () => {
    double.offline = true;
    const g = gateway();
    const code = double.issueActivationCode();
    expect(await g.licence.activate(code)).toMatchObject({ ok: false, retryable: true });
    const kept = secretFile();

    double.offline = false;
    await g.licence.retryPendingActivation();

    expect(secretFile().publicKey).toBe(kept.publicKey);
    expect(g.licence.evaluate().state).toBe('VALID');
  });
});
