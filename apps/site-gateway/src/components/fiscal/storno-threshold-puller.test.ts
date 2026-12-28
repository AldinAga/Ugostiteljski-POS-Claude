import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { FiscalizationService } from './fiscalization.service.js';
import {
  HttpStornoThresholdClient,
  type PendingStornoThreshold,
  type StornoThresholdAck,
  type StornoThresholdClient,
} from './storno-threshold-client.js';
import { StornoThresholdPuller } from './storno-threshold-puller.js';

/**
 * The owner sets the threshold in the cloud; the gateway pulls it onto its fiscal profile. What it
 * must never do: acknowledge a value it did not store, change the stored value when the cloud is
 * unreachable or unreadable, or store a value another tenant's profile was meant to hold.
 */

function makeLogger() {
  const lines: Array<{ level: string; args: unknown[] }> = [];
  const rec =
    (level: string) =>
    (...args: unknown[]) => {
      lines.push({ level, args });
    };
  return {
    lines,
    logger: {
      info: rec('info'),
      warn: rec('warn'),
      error: rec('error'),
      debug: rec('debug'),
    } as any,
  };
}

/** A scripted cloud: pending and acknowledge are spies whose answers the test sets. */
function makeCloud() {
  let pending: PendingStornoThreshold | null = null;
  let pendingError: Error | null = null;
  let ack: StornoThresholdAck | Error = 'ok';
  const client = {
    pending: vi.fn(async () => {
      if (pendingError) throw pendingError;
      return pending;
    }),
    acknowledge: vi.fn(async (_version: number) => {
      if (ack instanceof Error) throw ack;
      return ack;
    }),
  };
  return {
    client: client as typeof client & StornoThresholdClient,
    offer: (p: PendingStornoThreshold | null) => {
      pending = p;
    },
    failPending: (e: Error | null) => {
      pendingError = e;
    },
    answerAck: (a: StornoThresholdAck | Error) => {
      ack = a;
    },
  };
}

describe('StornoThresholdPuller', () => {
  let db: Database.Database;
  let service: FiscalizationService;
  let log: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    log = makeLogger();
    service = new FiscalizationService(db, log.logger);
  });

  afterEach(() => {
    db.close();
  });

  const profile = (id: string, tenant: string, location: string, threshold = 1000) =>
    service.upsertProfile({
      id,
      tenant_id: tenant,
      location_id: location,
      provider: 'mock',
      base_url: null,
      api_key_ref: null,
      pfr_type: 'LPFR',
      business_name: 'Test Bar',
      tin: '123456789',
      active: 1,
      fiscal_compliance_mode: 'enforced',
      storno_approval_threshold_minor: threshold,
    } as any);
  const threshold = (id: string) =>
    (
      db
        .prepare('SELECT storno_approval_threshold_minor AS v FROM fiscal_profiles WHERE id = ?')
        .get(id) as { v: number }
    ).v;
  const pullerFor = (cloud: ReturnType<typeof makeCloud>, tenantId?: string) =>
    new StornoThresholdPuller({
      client: cloud.client,
      store: service,
      logger: log.logger,
      tenantId,
    });

  it('writes the offered threshold, then acknowledges exactly that version', async () => {
    profile('p1', 't1', 'l1', 1000);
    const cloud = makeCloud();
    cloud.offer({ locationId: 'l1', thresholdMinor: 250000, version: 3 });
    await pullerFor(cloud).tick();

    expect(threshold('p1')).toBe(250000);
    expect(cloud.client.acknowledge).toHaveBeenCalledTimes(1);
    expect(cloud.client.acknowledge).toHaveBeenCalledWith(3);
    // The audit line carries who changed what: version, location, old and new value.
    const audit = log.lines.find(
      (l) => (l.args[0] as any)?.audit === 'fiscal_storno_threshold_applied'
    );
    expect(audit?.args[0]).toMatchObject({
      locationId: 'l1',
      version: 3,
      stornoApprovalThresholdMinor: { from: [1000], to: 250000 },
    });
  });

  it('does nothing and calls no acknowledge when nothing is pending', async () => {
    profile('p1', 't1', 'l1', 1000);
    const cloud = makeCloud();
    await pullerFor(cloud).tick();
    expect(threshold('p1')).toBe(1000);
    expect(cloud.client.acknowledge).not.toHaveBeenCalled();
  });

  it('keeps the last applied value when the cloud is unreachable or unreadable', async () => {
    profile('p1', 't1', 'l1', 1000);
    const cloud = makeCloud();
    cloud.failPending(new Error('fetch failed'));
    await pullerFor(cloud).tick();
    expect(threshold('p1')).toBe(1000);
    expect(cloud.client.acknowledge).not.toHaveBeenCalled();
  });

  it('does not acknowledge when there is no profile to hold the value, and logs it once', async () => {
    const cloud = makeCloud();
    cloud.offer({ locationId: 'l1', thresholdMinor: 5000, version: 1 });
    const puller = pullerFor(cloud);
    await puller.tick();
    await puller.tick();
    expect(cloud.client.acknowledge).not.toHaveBeenCalled();
    const noProfile = log.lines.filter((l) => String(l.args[1]).includes('no fiscal profile'));
    expect(noProfile).toHaveLength(1);
  });

  it('does not touch another location or another tenant', async () => {
    profile('mine', 't1', 'l1', 1000);
    profile('other-location', 't1', 'l2', 1000);
    profile('other-tenant', 't2', 'l1', 1000);
    const cloud = makeCloud();
    cloud.offer({ locationId: 'l1', thresholdMinor: 777, version: 1 });
    await pullerFor(cloud, 't1').tick();
    expect(threshold('mine')).toBe(777);
    expect(threshold('other-location')).toBe(1000);
    expect(threshold('other-tenant')).toBe(1000);
  });

  it('retries a lost acknowledgement: the same version is written again and acknowledged', async () => {
    profile('p1', 't1', 'l1', 1000);
    const cloud = makeCloud();
    cloud.offer({ locationId: 'l1', thresholdMinor: 4000, version: 2 });
    cloud.answerAck(new Error('timeout'));
    const puller = pullerFor(cloud);
    await puller.tick();
    // Written locally, but the cloud was not told: it still offers the version.
    expect(threshold('p1')).toBe(4000);
    cloud.answerAck('ok');
    await puller.tick();
    expect(cloud.client.acknowledge).toHaveBeenCalledTimes(2);
    expect(threshold('p1')).toBe(4000);
  });

  it('a 409 keeps the stored value and is not applied again by this process', async () => {
    profile('p1', 't1', 'l1', 1000);
    const cloud = makeCloud();
    cloud.offer({ locationId: 'l1', thresholdMinor: 4000, version: 2 });
    cloud.answerAck('stale');
    const puller = pullerFor(cloud);
    await puller.tick();
    expect(threshold('p1')).toBe(4000);
    // The owner sets another value afterwards: the refused version must not overwrite it.
    service.applyStornoThreshold('l1', 9000);
    await puller.tick();
    expect(threshold('p1')).toBe(9000);
    expect(cloud.client.acknowledge).toHaveBeenCalledTimes(1);
    expect(log.lines.some((l) => l.level === 'error' && String(l.args[1]).includes('newer'))).toBe(
      true
    );
  });

  it('a 404 is logged and the version is not applied again', async () => {
    profile('p1', 't1', 'l1', 1000);
    const cloud = makeCloud();
    cloud.offer({ locationId: 'l1', thresholdMinor: 4000, version: 7 });
    cloud.answerAck('unknown');
    const puller = pullerFor(cloud);
    await puller.tick();
    await puller.tick();
    expect(cloud.client.acknowledge).toHaveBeenCalledTimes(1);
    expect(
      log.lines.some((l) => l.level === 'error' && String(l.args[1]).includes('does not know'))
    ).toBe(true);
  });

  it('a failing local write leaves the version unacknowledged', async () => {
    profile('p1', 't1', 'l1', 1000);
    const cloud = makeCloud();
    cloud.offer({ locationId: 'l1', thresholdMinor: 4000, version: 2 });
    const broken = {
      applyStornoThreshold: () => {
        throw new Error('database is locked');
      },
    };
    await new StornoThresholdPuller({
      client: cloud.client,
      store: broken,
      logger: log.logger,
    }).tick();
    expect(cloud.client.acknowledge).not.toHaveBeenCalled();
    expect(threshold('p1')).toBe(1000);
  });
});

describe('HttpStornoThresholdClient', () => {
  const clientWith = (fetchImpl: typeof fetch) =>
    new HttpStornoThresholdClient({
      baseUrl: 'http://cloud.test/api/v1/',
      deviceId: 'dev-1',
      deviceCredential: 'secret-cred',
      fetchImpl,
    });
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('asks as the device, with no tenant or location in the request', async () => {
    const fetchImpl = vi.fn(async () => json(200, { pending: null }));
    await clientWith(fetchImpl as any).pending();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://cloud.test/api/v1/fiscal/storno-approval-threshold/pending');
    expect(init.headers).toMatchObject({
      'x-device-id': 'dev-1',
      'x-device-credential': 'secret-cred',
    });
    expect(init.body).toBeUndefined();
  });

  it('reads a pending threshold', async () => {
    const fetchImpl = async () =>
      json(200, { pending: { locationId: 'l1', thresholdMinor: 5000, version: 4 } });
    await expect(clientWith(fetchImpl as any).pending()).resolves.toEqual({
      locationId: 'l1',
      thresholdMinor: 5000,
      version: 4,
    });
  });

  it.each([
    ['negative amount', { locationId: 'l1', thresholdMinor: -1, version: 1 }],
    ['fractional amount', { locationId: 'l1', thresholdMinor: 1.5, version: 1 }],
    ['amount past 2^53', { locationId: 'l1', thresholdMinor: 2 ** 53, version: 1 }],
    ['zero version', { locationId: 'l1', thresholdMinor: 1, version: 0 }],
    ['version past int32', { locationId: 'l1', thresholdMinor: 1, version: 2147483648 }],
    ['empty location', { locationId: '', thresholdMinor: 1, version: 1 }],
    ['string amount', { locationId: 'l1', thresholdMinor: '100', version: 1 }],
  ])('refuses an unreadable body: %s', async (_name, pending) => {
    const fetchImpl = async () => json(200, { pending });
    await expect(clientWith(fetchImpl as any).pending()).rejects.toThrow(/invalid pending/);
  });

  it('throws on a non-2xx pending answer', async () => {
    const fetchImpl = async () => json(401, {});
    await expect(clientWith(fetchImpl as any).pending()).rejects.toThrow(/401/);
  });

  it.each([
    [200, 'ok'],
    [404, 'unknown'],
    [409, 'stale'],
  ])('maps acknowledge %i to %s', async (status, expected) => {
    const fetchImpl = vi.fn(async () => json(status, {}));
    await expect(clientWith(fetchImpl as any).acknowledge(5)).resolves.toBe(expected);
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ version: 5 });
  });

  it('throws on a 500 acknowledge, so the puller retries', async () => {
    const fetchImpl = async () => json(500, {});
    await expect(clientWith(fetchImpl as any).acknowledge(5)).rejects.toThrow(/500/);
  });
});

/**
 * The real client in front of the real puller and a real profile: whatever the cloud does wrong, the
 * stored threshold stays what it was (never 0, which would ask a supervisor for nothing), nothing is
 * acknowledged, and the cloud's next good answer is still applied. Only `fetch` is scripted.
 */
describe('a silent or broken cloud never changes the stored threshold', () => {
  let db: Database.Database;
  let service: FiscalizationService;
  let log: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    log = makeLogger();
    service = new FiscalizationService(db, log.logger);
    service.upsertProfile({
      id: 'p1',
      tenant_id: 't1',
      location_id: 'l1',
      provider: 'mock',
      base_url: null,
      api_key_ref: null,
      pfr_type: 'LPFR',
      business_name: null,
      tin: null,
      active: 1,
      fiscal_compliance_mode: 'required',
      storno_approval_threshold_minor: 250000,
    } as any);
  });
  afterEach(() => db.close());

  const stored = () =>
    (
      db
        .prepare('SELECT storno_approval_threshold_minor AS v FROM fiscal_profiles WHERE id = ?')
        .get('p1') as { v: number }
    ).v;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const run = async (fetchImpl: (url: string, init: RequestInit) => Promise<Response>) => {
    const calls: string[] = [];
    const puller = new StornoThresholdPuller({
      client: new HttpStornoThresholdClient({
        baseUrl: 'http://cloud.test/api/v1',
        deviceId: 'dev-1',
        deviceCredential: 'c',
        fetchImpl: (async (url: string, init: RequestInit) => {
          calls.push(`${init.method} ${url}`);
          return fetchImpl(url, init);
        }) as any,
      }),
      store: service,
      logger: log.logger,
      tenantId: 't1',
    });
    await puller.tick();
    return calls;
  };

  it.each<[string, (url: string, init: RequestInit) => Promise<Response>]>([
    [
      'the connection fails',
      async () => {
        throw new TypeError('fetch failed');
      },
    ],
    [
      'the request times out',
      async () => {
        throw Object.assign(new Error('aborted'), { name: 'TimeoutError' });
      },
    ],
    ['the cloud answers 500', async () => json(500, {})],
    ['the cloud answers 401 (credential refused)', async () => json(401, {})],
    ['the body is not JSON', async () => new Response('<html>oops</html>', { status: 200 })],
    ['the body is empty', async () => new Response('', { status: 200 })],
    ['the body is an empty object', async () => json(200, {})],
    ['the pending field is an empty object', async () => json(200, { pending: {} })],
    [
      'the amount is negative',
      async () => json(200, { pending: { locationId: 'l1', thresholdMinor: -1, version: 2 } }),
    ],
    [
      'the amount is a string',
      async () => json(200, { pending: { locationId: 'l1', thresholdMinor: '0', version: 2 } }),
    ],
    [
      'the amount is null',
      async () => json(200, { pending: { locationId: 'l1', thresholdMinor: null, version: 2 } }),
    ],
  ])('when %s: the value stays 250000 and nothing is acknowledged', async (_name, fetchImpl) => {
    const calls = await run(fetchImpl);
    expect(stored()).toBe(250000);
    expect(calls.every((c) => c.startsWith('GET '))).toBe(true);
    expect(calls.some((c) => c.includes('/acknowledge'))).toBe(false);
  });

  it('after a bad answer the next good one is applied and acknowledged once', async () => {
    await run(async () => json(500, {}));
    expect(stored()).toBe(250000);
    const calls = await run(async (url) =>
      url.endsWith('/pending')
        ? json(200, { pending: { locationId: 'l1', thresholdMinor: 40000, version: 3 } })
        : json(200, {})
    );
    expect(stored()).toBe(40000);
    expect(calls.filter((c) => c.includes('/acknowledge'))).toHaveLength(1);
  });

  it('a legitimate 0 from the owner is applied (0 is a real choice, not a failure value)', async () => {
    await run(async (url) =>
      url.endsWith('/pending')
        ? json(200, { pending: { locationId: 'l1', thresholdMinor: 0, version: 4 } })
        : json(200, {})
    );
    expect(stored()).toBe(0);
  });
});
