import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { cloudLinkPath, getLinkState, setLinkState } from '../bootstrap/cloud-link.js';
import { runMigrations } from '../database/migrate.js';
import { HeartbeatWorker } from './heartbeat-worker.js';
import { DevicePairingService } from './device-pairing.js';

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as any;
}

describe('HeartbeatWorker', () => {
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    logger = makeLogger();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('POSTs the device credential to the configured endpoint on tickOnce()', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ deviceId: 'dev-1' }), { status: 200 }));

    const worker = new HeartbeatWorker(
      logger,
      {
        endpointUrl: 'https://cloud.example/devices/dev-1/heartbeat',
        credential: 'the-secret-credential',
      },
      fetchMock as any
    );

    await worker.tickOnce();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://cloud.example/devices/dev-1/heartbeat');
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body);
    expect(body.credential).toBe('the-secret-credential');
  });

  it('sends the first beat at once on start, then one on every timer tick', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const worker = new HeartbeatWorker(
      logger,
      {
        endpointUrl: 'https://cloud.example/devices/dev-1/heartbeat',
        credential: 'cred',
        intervalMs: 5000,
      },
      fetchMock as any
    );

    worker.start();
    // The cloud learns the gateway's state and LAN address at once, not 45 s after a restart.
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    worker.stop();
    await vi.advanceTimersByTimeAsync(10000);
    expect(fetchMock).toHaveBeenCalledTimes(3); // no more beats after stop()
  });

  it('does not throw and logs a warning when the cloud is unreachable', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    const worker = new HeartbeatWorker(
      logger,
      { endpointUrl: 'https://cloud.example/devices/dev-1/heartbeat', credential: 'cred' },
      fetchMock as any
    );

    await expect(worker.tickOnce()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('does not throw and logs a warning on a non-2xx response', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('unauthorized', { status: 401 }));
    const worker = new HeartbeatWorker(
      logger,
      { endpointUrl: 'https://cloud.example/devices/dev-1/heartbeat', credential: 'wrong-cred' },
      fetchMock as any
    );

    await expect(worker.tickOnce()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('recovers on the next tick after a failure (missed beat is just missed, not fatal)', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const worker = new HeartbeatWorker(
      logger,
      {
        endpointUrl: 'https://cloud.example/devices/dev-1/heartbeat',
        credential: 'cred',
        intervalMs: 1000,
      },
      fetchMock as any
    );

    worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    worker.stop();
  });

  it('guards against overlapping ticks when a request is slow', async () => {
    let resolveFetch: (value: Response) => void = () => {};
    const fetchMock = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })
    );

    const worker = new HeartbeatWorker(
      logger,
      { endpointUrl: 'https://cloud.example/devices/dev-1/heartbeat', credential: 'cred' },
      fetchMock as any
    );

    const firstTick = worker.tickOnce();
    // A second tick while the first is still in flight should be a no-op.
    await worker.tickOnce();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch(new Response('{}', { status: 200 }));
    await firstTick;
  });

  it('start() is idempotent — calling it twice does not create a second timer', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const worker = new HeartbeatWorker(
      logger,
      {
        endpointUrl: 'https://cloud.example/devices/dev-1/heartbeat',
        credential: 'cred',
        intervalMs: 1000,
      },
      fetchMock as any
    );

    worker.start();
    worker.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    worker.stop();
  });

  describe('extended heartbeat', () => {
    const endpoint = 'https://cloud.example/devices/dev-1/heartbeat';
    const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

    it('sends lanUrls, appVersion, terminals and legacyTerminalCount with the credential', async () => {
      const fetchMock = vi.fn().mockResolvedValue(ok({}));
      const worker = new HeartbeatWorker(
        logger,
        {
          endpointUrl: endpoint,
          credential: 'cred',
          appVersion: '1.2.3',
          lanUrls: () => ['http://192.168.1.20:3100'],
          terminalReport: () => ({
            terminals: [{ id: 'abc', lastSeenAt: null, appVersion: null }],
            legacyTerminalCount: 2,
          }),
        },
        fetchMock as any
      );
      await worker.tickOnce();
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
        credential: 'cred',
        lanUrls: ['http://192.168.1.20:3100'],
        appVersion: '1.2.3',
        terminals: [{ id: 'abc', lastSeenAt: null, appVersion: null }],
        legacyTerminalCount: 2,
      });
    });

    it('honours nextHeartbeatSec of 5', async () => {
      const fetchMock = vi.fn().mockResolvedValue(ok({ nextHeartbeatSec: 5 }));
      const worker = new HeartbeatWorker(
        logger,
        { endpointUrl: endpoint, credential: 'c' },
        fetchMock as any
      );
      worker.start();
      await vi.advanceTimersByTimeAsync(0); // the first beat goes out at once
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(4999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      worker.stop();
    });

    it('clamps nextHeartbeatSec to 5..300', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(ok({ nextHeartbeatSec: 1 }))
        .mockResolvedValueOnce(ok({ nextHeartbeatSec: 100000 }))
        .mockResolvedValue(ok({}));
      const worker = new HeartbeatWorker(
        logger,
        { endpointUrl: endpoint, credential: 'c', intervalMs: 1000 },
        fetchMock as any
      );
      worker.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5000); // 1 s raised to 5 s
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(299999); // 100000 s lowered to 300 s
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      worker.stop();
    });

    it('a garbage nextHeartbeatSec falls back to 45', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(ok({ nextHeartbeatSec: 'soon' }))
        .mockResolvedValue(ok({ nextHeartbeatSec: null }));
      const worker = new HeartbeatWorker(
        logger,
        { endpointUrl: endpoint, credential: 'c' },
        fetchMock as any
      );
      worker.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(44999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      worker.stop();
    });

    it('a 429 waits Retry-After or 45 s, whichever is longer', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response('slow down', { status: 429, headers: { 'Retry-After': '120' } })
        )
        .mockResolvedValueOnce(
          new Response('slow down', { status: 429, headers: { 'Retry-After': '3' } })
        )
        .mockResolvedValue(ok({}));
      const worker = new HeartbeatWorker(
        logger,
        { endpointUrl: endpoint, credential: 'c', intervalMs: 1000 },
        fetchMock as any
      );
      worker.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(119999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      // Retry-After of 3 s is shorter than the 45 s floor.
      await vi.advanceTimersByTimeAsync(44999);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      worker.stop();
    });

    it('revokes terminals the cloud lists', async () => {
      const revokeTerminals = vi.fn().mockResolvedValue(undefined);
      const fetchMock = vi.fn().mockResolvedValue(ok({ revokedTerminalIds: ['t-1', 't-2'] }));
      const worker = new HeartbeatWorker(
        logger,
        { endpointUrl: endpoint, credential: 'c', revokeTerminals },
        fetchMock as any
      );
      await worker.tickOnce();
      expect(revokeTerminals).toHaveBeenCalledWith(['t-1', 't-2']);
    });

    it('links the offline-paired terminals the cloud lists, and only those', async () => {
      const linkOfflineTerminals = vi.fn().mockResolvedValue(undefined);
      // The body is built the way cloud-api builds it (HeartbeatResult).
      const fetchMock = vi.fn().mockResolvedValue(
        ok({
          nextHeartbeatSec: 45,
          revokedTerminalIds: [],
          linkedOfflineTerminalIds: ['t-1', 42, 't-2'],
        })
      );
      const worker = new HeartbeatWorker(
        logger,
        { endpointUrl: endpoint, credential: 'c', linkOfflineTerminals },
        fetchMock as any
      );
      await worker.tickOnce();
      expect(linkOfflineTerminals).toHaveBeenCalledWith(['t-1', 't-2']);
    });

    it('does not call the linker when the cloud lists nothing, or an older cloud omits the field', async () => {
      const linkOfflineTerminals = vi.fn().mockResolvedValue(undefined);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(ok({ linkedOfflineTerminalIds: [] }))
        .mockResolvedValueOnce(ok({ revokedTerminalIds: [] }));
      const worker = new HeartbeatWorker(
        logger,
        { endpointUrl: endpoint, credential: 'c', linkOfflineTerminals },
        fetchMock as any
      );
      await worker.tickOnce();
      await worker.tickOnce();
      expect(linkOfflineTerminals).not.toHaveBeenCalled();
    });

    it('reports the offline-paired rows the cloud answered without listing', async () => {
      const offlineNotLinked = vi.fn();
      const linkOfflineTerminals = vi.fn().mockResolvedValue(undefined);
      const report = {
        terminals: [
          {
            id: 'a',
            lastSeenAt: null,
            appVersion: null,
            offlinePaired: { deviceType: 'pos', name: 'A' },
          },
          {
            id: 'b',
            lastSeenAt: null,
            appVersion: null,
            offlinePaired: { deviceType: 'kds', name: 'B' },
          },
          // A cloud-origin terminal is not offline-paired and never counts as refused.
          { id: 'c', lastSeenAt: null, appVersion: null },
        ],
        legacyTerminalCount: 0,
      };
      const fetchMock = vi.fn().mockResolvedValue(ok({ linkedOfflineTerminalIds: ['a'] }));
      const worker = new HeartbeatWorker(
        logger,
        {
          endpointUrl: endpoint,
          credential: 'c',
          terminalReport: () => report as any,
          linkOfflineTerminals,
          offlineNotLinked,
        },
        fetchMock as any
      );
      await worker.tickOnce();
      expect(linkOfflineTerminals).toHaveBeenCalledWith(['a']);
      expect(offlineNotLinked).toHaveBeenCalledWith(['b']);
    });

    it('counts nothing when the beat failed', async () => {
      const offlineNotLinked = vi.fn();
      const report = {
        terminals: [
          {
            id: 'a',
            lastSeenAt: null,
            appVersion: null,
            offlinePaired: { deviceType: 'pos', name: 'A' },
          },
        ],
        legacyTerminalCount: 0,
      };
      const fetchMock = vi.fn().mockResolvedValue(new Response('boom', { status: 500 }));
      const worker = new HeartbeatWorker(
        logger,
        {
          endpointUrl: endpoint,
          credential: 'c',
          terminalReport: () => report as any,
          offlineNotLinked,
        },
        fetchMock as any
      );
      await worker.tickOnce();
      expect(offlineNotLinked).not.toHaveBeenCalled();
    });

    it('keeps beating when linking throws', async () => {
      const linkOfflineTerminals = vi.fn().mockRejectedValue(new Error('boom'));
      const fetchMock = vi.fn().mockResolvedValue(ok({ linkedOfflineTerminalIds: ['t-1'] }));
      const worker = new HeartbeatWorker(
        logger,
        { endpointUrl: endpoint, credential: 'c', linkOfflineTerminals },
        fetchMock as any
      );
      await worker.tickOnce();
      expect(logger.error).toHaveBeenCalled();
    });

    it('keeps beating when applying revocations throws', async () => {
      const revokeTerminals = vi.fn().mockRejectedValue(new Error('boom'));
      const fetchMock = vi
        .fn()
        .mockResolvedValue(ok({ revokedTerminalIds: ['t-1'], nextHeartbeatSec: 5 }));
      const worker = new HeartbeatWorker(
        logger,
        { endpointUrl: endpoint, credential: 'c', revokeTerminals, intervalMs: 1000 },
        fetchMock as any
      );
      worker.start();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(logger.error).toHaveBeenCalled();
      worker.stop();
    });
  });
});

describe('HeartbeatWorker: a revoked device', () => {
  const endpoint = 'https://cloud.example/devices/dev-1/heartbeat';
  const unauthorized = (body: unknown) => new Response(JSON.stringify(body), { status: 401 });
  let logger: ReturnType<typeof makeLogger>;
  let db: Database.Database;

  beforeEach(() => {
    logger = makeLogger();
    db = new Database(':memory:');
    runMigrations(db);
  });

  function worker(fetchMock: unknown) {
    return new HeartbeatWorker(
      logger,
      {
        endpointUrl: endpoint,
        credential: 'c',
        onRevoked: () => setLinkState(db, 'revoked'),
      },
      fetchMock as any
    );
  }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-link-'));
  afterEach(() => {
    fs.rmSync(cloudLinkPath(dataDir), { force: true });
  });

  it('a DEVICE_REVOKED heartbeat switches the setup state to revoked, a plain 401 does not', async () => {
    fs.writeFileSync(
      cloudLinkPath(dataDir),
      JSON.stringify({ deviceId: 'd', deviceCredential: 'c', tenantId: 't', cloudApiUrl: 'u' })
    );
    expect(getLinkState(dataDir, db)).toBe('linked');

    await worker(
      vi.fn().mockResolvedValue(unauthorized({ message: 'Invalid device credential' }))
    ).tickOnce();
    expect(getLinkState(dataDir, db)).toBe('linked');

    // Matched on the code, not on the wording.
    await worker(
      vi.fn().mockResolvedValue(unauthorized({ code: 'DEVICE_REVOKED', message: 'whatever' }))
    ).tickOnce();
    expect(getLinkState(dataDir, db)).toBe('revoked');
  });

  it('a DEVICE_REVOKED heartbeat revokes every local terminal before the worker stops', async () => {
    const pairing = new DevicePairingService(
      { SITE_ID: 'site-1', TENANT_ID: 't', LOCATION_ID: 'l' } as any,
      db,
      logger as any
    );
    for (const id of ['till-1', 'kds-1']) {
      db.prepare(
        `INSERT INTO device (id, site_id, credential_hash, tenant_id, status, origin, cloud_device_id)
         VALUES (?, 'site-1', 'h', 't', 'active', 'cloud', ?)`
      ).run(id, id);
    }
    const order: string[] = [];
    const w = new HeartbeatWorker(
      logger,
      {
        endpointUrl: endpoint,
        credential: 'c',
        revokeAllTerminals: () => {
          order.push('terminals');
          pairing.revokeAllTerminals();
        },
        onRevoked: () => order.push('gateway'),
      },
      vi.fn().mockResolvedValue(unauthorized({ code: 'DEVICE_REVOKED' })) as any
    );

    await w.tickOnce();

    // The cloud's cascade already revoked them; the gateway now agrees, so their credentials stop
    // working here too and the tills land on "Unesite kod".
    expect(order).toEqual(['terminals', 'gateway']);
    const rows = db.prepare('SELECT status, credential_hash FROM device').all() as any[];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.status).toBe('revoked');
      expect(row.credential_hash).toBeNull();
    }
    pairing.stop();
  });

  it('a 401 whose text merely says revoked is not a revocation', async () => {
    const onRevoked = vi.fn();
    const w = new HeartbeatWorker(
      logger,
      { endpointUrl: endpoint, credential: 'c', onRevoked },
      vi.fn().mockResolvedValue(unauthorized({ message: 'Device is revoked' })) as any
    );
    await w.tickOnce();
    expect(onRevoked).not.toHaveBeenCalled();
  });

  it('stops beating once revoked: a dead credential is not retried forever', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(unauthorized({ code: 'DEVICE_REVOKED' }));
    const w = new HeartbeatWorker(
      logger,
      { endpointUrl: endpoint, credential: 'c', intervalMs: 1000, onRevoked: () => {} },
      fetchMock as any
    );
    w.start();
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});
