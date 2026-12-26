import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { ParentDouble } from '../test-support/parent-double.js';
import { HardLockManager } from '../components/hard-lock.js';
import { ModuleAccessResolver } from '../components/module-access-resolver.js';
import type { Config } from '../config/index.js';
import { LicenceStore } from './licence-store.js';
import { LicenceClient, ParentRefusal, ParentUnavailable } from './licence-client.js';
import { linkToCloud, readCloudLink } from '../bootstrap/cloud-link.js';
import { LicenceManager } from './licence-manager.js';
import { TrustedClock } from './trusted-clock.js';

/**
 * Hard requirement: a cloud outage, timeout, 5xx, malformed body or network error must never lock
 * the till. Only an authoritative answer may: a signed licence that is really expired/suspended,
 * or a 4xx `installation_revoked` from the parent. Every case below runs against the real SDK
 * (ParentDouble signs and verifies for real); the fault is injected in front of the double.
 */

const DAY = 24 * 60 * 60 * 1000;
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

let dataDir: string;
let db: Database.Database;
let double: ParentDouble;
let nowMs: number;
const now = () => new Date(nowMs);
/** When set, answers instead of the parent. Null = the parent answers. */
let fault: ((input: any, init?: any) => Promise<Response> | Response) | null = null;
const seenSignals: Array<AbortSignal | undefined> = [];

const flakyFetch = (async (input: any, init?: any) => {
  seenSignals.push(init?.signal);
  if (fault) return fault(input, init);
  return double.fetch(input, init);
}) as typeof fetch;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'licence-outage-'));
  db = new Database(path.join(dataDir, 'site-gateway.db'));
  runMigrations(db);
  nowMs = Date.parse('2026-10-13T10:00:00.000Z');
  double = new ParentDouble(now());
  double.now = now;
  fault = null;
  seenSignals.length = 0;
});
afterEach(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function gateway() {
  const store = new LicenceStore(db, dataDir);
  const client = new LicenceClient({ baseUrl: double.baseUrl, fetchImpl: flakyFetch, now });
  const licence = new LicenceManager({
    store,
    client,
    rootKeySet: double.rootKeySet(),
    logger,
    version: '1.4.0',
    now,
    heartbeatIntervalMs: 1000,
  });
  const clock = new TrustedClock(db, { memory: () => store.getMemory(), now });
  const hardLock = new HardLockManager({} as Config, { licence, clock }, logger);
  const modules = new ModuleAccessResolver({} as Config, licence);
  return { store, licence, hardLock, modules };
}

async function activated() {
  const g = gateway();
  expect(await g.licence.activate(double.issueActivationCode())).toMatchObject({ ok: true });
  return g;
}

const text = (status: number, body: string, type = 'text/html') =>
  new Response(body, { status, headers: { 'content-type': type } });
const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Everything the till depends on, read after a failed refresh. */
async function expectTillStillWorks(g: Awaited<ReturnType<typeof activated>>, revision: number) {
  const state = await g.hardLock.forceRefresh();
  expect(state.isLocked).toBe(false);
  expect(g.licence.evaluate()).toMatchObject({ state: 'VALID', revoked: false, revision });
  expect(g.modules.resolve({ tenantId: 't', moduleKey: 'orders' }).enabled).toBe(true);
  let status = 0;
  await g.hardLock.hardLockMiddleware(
    { method: 'POST', url: '/api/orders', headers: {} },
    {
      code: (n: number) => ({
        send: () => {
          status = n;
        },
      }),
    }
  );
  expect(status).toBe(0); // no 423: the business write went through
}

// Faults where "I don't know" is the only honest reading: no verdict either way.
const UNKNOWN: Array<[string, () => Promise<Response> | Response, RegExp]> = [
  [
    'connection refused',
    () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    },
    /nije dostupan/,
  ],
  [
    'timeout (AbortSignal.timeout fires)',
    () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    },
    /nije dostupan \(TimeoutError\)/,
  ],
  ['HTTP 500 html', () => text(500, '<h1>Internal Server Error</h1>'), /HTTP 500/],
  ['HTTP 502 from a proxy', () => text(502, 'Bad Gateway'), /HTTP 502/],
  ['HTTP 503 json', () => jsonRes(503, { message: 'maintenance' }), /HTTP 503/],
  [
    // A 5xx is never a verdict, even if its body quotes the revocation code.
    'HTTP 503 whose body says installation_revoked',
    () => jsonRes(503, { code: 'installation_revoked', message: 'x' }),
    /HTTP 503/,
  ],
  [
    'HTTP 403 from a captive portal / WAF (not JSON)',
    () => text(403, '<html>blocked</html>'),
    /HTTP 403/,
  ],
  [
    'HTTP 403 with some other code',
    () => jsonRes(403, { code: 'forbidden_for_now', message: 'nope' }),
    /forbidden_for_now/,
  ],
  [
    'HTTP 401 request_unauthenticated (our clock or signature is off)',
    () => jsonRes(401, { code: 'request_unauthenticated', message: 'x' }),
    /potpis gateway-a/,
  ],
  [
    'HTTP 429',
    () => jsonRes(429, { code: 'too_many_requests', message: 'slow down' }),
    /429|too_many/,
  ],
  ['HTTP 404 route missing', () => text(404, 'Not Found'), /HTTP 404/],
  [
    'HTTP 200 with a non-JSON body',
    () => text(200, '<html>Welcome to hotel wifi</html>'),
    /neočekivan/,
  ],
  ['HTTP 200 with an empty body', () => text(200, ''), /neočekivan/],
  ['HTTP 200 with JSON of the wrong shape', () => jsonRes(200, { ok: true }), /neočekivan/],
];

describe('cloud trouble never locks the till (heartbeat)', () => {
  it.each(UNKNOWN)('%s', async (_name, answer, message) => {
    const g = await activated();
    const revision = g.licence.evaluate().revision!;
    fault = answer;

    await g.licence.heartbeat();

    await expectTillStillWorks(g, revision);
    const snap = g.licence.evaluate();
    // Honest: the failure is recorded with a reason, never a success.
    expect(snap.lastRefreshError).toMatch(message);
    expect(g.store.getRecord().revokedAt).toBeNull();
    // A refusal means the parent answered; everything else means we do not know.
    const answered = /other code|HTTP 401|HTTP 429/.test(_name);
    expect(snap.centralAdminReachable).toBe(answered);
  });
});

describe('cloud trouble never locks the till (licence fetch)', () => {
  it.each(UNKNOWN)('%s', async (_name, answer, headerMessage) => {
    const g = await activated();
    const revision = g.licence.evaluate().revision!;
    fault = answer;
    // The licence endpoint words its own 200-but-unusable answers differently from the heartbeat.
    const message = _name.startsWith('HTTP 200') ? /pročitati|prošla proveru/ : headerMessage;

    await g.licence.refreshLicence();

    await expectTillStillWorks(g, revision);
    expect(g.licence.evaluate().lastRefreshError).toMatch(message);
  });

  it.each([
    ['an empty object', {}],
    ['null', null],
    ['an array', []],
    ['a licence with a forged signature', undefined],
  ])('a 200 carrying %s keeps the stored licence and says so', async (_name, body) => {
    const g = await activated();
    const revision = g.licence.evaluate().revision!;
    const forged = JSON.parse(JSON.stringify(double.currentLicence()));
    forged.payload.revision = revision + 1;
    forged.payload.modules = ['orders', 'kds', 'extra'];
    fault = () => jsonRes(200, body === undefined ? forged : body);

    await g.licence.refreshLicence();

    await expectTillStillWorks(g, revision);
    expect(g.licence.evaluate().lastRefreshError).toMatch(/nije prošla proveru|pročitati/);
  });
});

describe('what does lock: only an authoritative answer', () => {
  it('a 403 installation_revoked from the parent locks, and stays locked after a restart', async () => {
    const g = await activated();
    double.revoke(g.store.getInstallationId()!);
    // Unsigned verdict: three of them, more than an hour apart in total, are needed.
    for (let i = 0; i < 3; i++) {
      if (i > 0) nowMs += 31 * 60 * 1000;
      await g.licence.heartbeat();
    }
    expect(await g.hardLock.forceRefresh()).toMatchObject({
      isLocked: true,
      reasonCode: 'INSTALLATION_REVOKED',
    });
    expect((await gateway().hardLock.forceRefresh()).reasonCode).toBe('INSTALLATION_REVOKED');
  });

  it('an authentic suspended licence delivered by the parent locks as suspended', async () => {
    const g = await activated();
    double.reissue({
      subscriptionStatus: 'suspended',
      validUntil: new Date(nowMs - DAY),
      graceUntil: new Date(nowMs - DAY),
    });
    await g.licence.refreshLicence();
    expect(await g.hardLock.forceRefresh()).toMatchObject({
      isLocked: true,
      reasonCode: 'ENTITLEMENT_SUSPENDED',
    });
  });
});

describe('activation through linkToCloud: a parent that answers badly is "unknown", not a refusal', () => {
  // A 5xx that still carries a `{code}` body, and a 200 that is not an activation answer.
  const BAD: Array<[string, () => Response]> = [
    [
      'HTTP 500 with a code in the body',
      () => jsonRes(500, { code: 'internal_error', message: 'x' }),
    ],
    ['HTTP 502 html', () => text(502, '<h1>Bad Gateway</h1>')],
    ['HTTP 200 with a garbage body', () => text(200, '<html>hotel wifi</html>')],
    ['HTTP 200 with JSON of the wrong shape', () => jsonRes(200, { ok: true })],
  ];

  it.each(BAD)('client: %s is ParentUnavailable, never ParentRefusal', async (_n, answer) => {
    const client = new LicenceClient({
      baseUrl: double.baseUrl,
      fetchImpl: (async () => answer()) as any,
      now,
    });
    const err = await client.activate('CODE', 'pub').catch((e) => e);
    expect(err).toBeInstanceOf(ParentUnavailable);
    expect(err).not.toBeInstanceOf(ParentRefusal);
  });

  it.each(BAD)('%s keeps the code for a retry and records no installation', async (_n, answer) => {
    const g = gateway();
    fault = answer;
    const code = double.issueActivationCode();

    const outcome = await g.licence.activate(code);

    expect(outcome).toMatchObject({ ok: false, retryable: true });
    expect(g.store.readSecret()?.pendingActivationCode).toBe(code);
    expect(g.store.getRecord().installationId).toBeNull();
    expect(g.licence.evaluate().centralAdminReachable).toBe(false);
    // The same code still works once the parent is healthy again.
    fault = null;
    await g.licence.retryPendingActivation();
    expect(g.store.getRecord().installationId).not.toBeNull();
  });

  it('linkToCloud keeps the pairing and reports an unactivated, unlocked-to-retry gateway', async () => {
    const g = gateway();
    fault = () => jsonRes(503, { code: 'installation_revoked', message: 'x' });
    const code = double.issueActivationCode();
    const redeem = (async (url: any) =>
      String(url).endsWith('/trust-keys')
        ? jsonRes(200, { employeeAssertion: { publicKey: 'K' } })
        : jsonRes(201, {
            deviceId: 'd-1',
            credential: 'f'.repeat(64),
            device: { id: 'd-1', tenantId: 't-1', locationId: 'l-1', deviceType: 'site_gateway' },
            activationCode: code,
          })) as typeof fetch;

    const result = await linkToCloud({
      dataDir,
      cloudApiUrl: 'https://c.rs',
      code: 'K7QM4XP2RA',
      name: 'G',
      fetchImpl: redeem,
      activateLicence: (c) => g.licence.activate(c),
    });

    expect(result.licenceActivated).toBe(false);
    expect(result.warnings.join(' ')).toMatch(/Licenca nije aktivirana/);
    expect(readCloudLink(dataDir)?.deviceId).toBe('d-1'); // pairing survives
    expect(g.store.getRecord().revokedAt).toBeNull(); // a 5xx is not a revocation verdict
    expect(g.store.readSecret()?.pendingActivationCode).toBe(code);
    // Real file work for the pairing: about 6 s on a slow machine, over vitest's 5 s default.
  }, 30_000);
});

describe('a slow cloud', () => {
  it('a heartbeat that never answers does not hold the till; the request carries a timeout', async () => {
    const g = await activated();
    const revision = g.licence.evaluate().revision!;
    let release!: (r: Response) => void;
    fault = () => new Promise<Response>((resolve) => (release = resolve));

    const pending = g.licence.heartbeat();
    await Promise.resolve();
    // Still waiting on the cloud, and the till is unaffected.
    await expectTillStillWorks(g, revision);
    const signal = seenSignals.at(-1);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal!.aborted).toBe(false);

    // The cloud finally answers with a 503: the late failure is recorded, nothing locks.
    release(text(503, 'busy'));
    await pending;
    await expectTillStillWorks(g, revision);
    expect(g.licence.evaluate().lastRefreshError).toMatch(/HTTP 503/);
  });
});

describe('recovery after an outage', () => {
  it('a long outage does not accumulate toward a lock; the first good beat clears the error', async () => {
    const g = await activated();
    const revision = g.licence.evaluate().revision!;
    fault = () => text(502, 'Bad Gateway');
    for (let i = 0; i < 25; i++) {
      nowMs += 5 * 60 * 1000;
      await g.licence.heartbeat();
    }
    await expectTillStillWorks(g, revision);
    expect(g.licence.evaluate()).toMatchObject({ centralAdminReachable: false });
    expect(g.licence.evaluate().lastRefreshError).toMatch(/502/);

    fault = null;
    await g.licence.heartbeat();
    const snap = g.licence.evaluate();
    expect(snap).toMatchObject({
      state: 'VALID',
      centralAdminReachable: true,
      lastRefreshError: null,
    });
    expect(snap.lastContactAt).toBe(now().toISOString());
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(false);
  });

  it('grace through an outage, then the renewal that arrives on recovery unlocks to VALID', async () => {
    const g = await activated();
    fault = () => {
      throw new TypeError('fetch failed');
    };
    nowMs += 33 * DAY; // past valid_until, inside grace
    await g.licence.heartbeat();
    expect(g.licence.evaluate().state).toBe('GRACE');
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(false);

    // The cloud comes back and has renewed the licence while we were away.
    fault = null;
    double.reissue({
      validUntil: new Date(nowMs + 30 * DAY),
      graceUntil: new Date(nowMs + 37 * DAY),
    });
    await g.licence.heartbeat();
    expect(g.licence.evaluate()).toMatchObject({ state: 'VALID', lastRefreshError: null });
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(false);
  });

  it('a change made while the cloud was away (module off) applies on recovery, not before', async () => {
    const g = await activated();
    fault = () => text(503, 'down');
    double.reissue({ modules: ['kds'] });
    await g.licence.heartbeat();
    expect(g.modules.resolve({ tenantId: 't', moduleKey: 'orders' }).enabled).toBe(true);

    fault = null;
    await g.licence.heartbeat();
    expect(g.modules.resolve({ tenantId: 't', moduleKey: 'orders' })).toMatchObject({
      enabled: false,
      reason: 'MODULE_DISABLED_BY_CENTRAL',
    });
  });

  it('the timer keeps ticking through a failing cloud and picks up on the first good tick', async () => {
    vi.useFakeTimers();
    try {
      const g = await activated();
      fault = () => text(500, 'boom');
      g.licence.start();
      await vi.advanceTimersByTimeAsync(3500);
      expect(g.licence.evaluate().lastRefreshError).toMatch(/HTTP 500/);
      expect((await g.hardLock.forceRefresh()).isLocked).toBe(false);

      fault = null;
      await vi.advanceTimersByTimeAsync(1500);
      expect(g.licence.evaluate()).toMatchObject({
        lastRefreshError: null,
        centralAdminReachable: true,
      });
      g.licence.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('hard lock does not wait for the cloud-api health probe', () => {
  it('a cloud-api that accepts the connection and never answers does not stall the till', async () => {
    const g = await activated();
    const hardLock = new HardLockManager(
      {
        CLOUD_API_URL: 'https://cloud.example',
        cloudApiBaseUrl: 'https://cloud.example/api/v1',
      } as Config,
      {
        licence: g.licence,
        clock: new TrustedClock(db, { memory: () => g.store.getMemory(), now }),
      },
      logger
    );
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch; // hangs forever
    try {
      const settled = await Promise.race([
        hardLock.getHardLockState().then(() => 'answered'),
        new Promise((resolve) => setTimeout(() => resolve('stalled'), 50)),
      ]);
      expect(settled).toBe('answered');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
