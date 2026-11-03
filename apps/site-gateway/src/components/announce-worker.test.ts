import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AnnounceWorker,
  fingerprintOf,
  readAnnouncementFingerprint,
  readClaimCode,
  readClaimPending,
} from './announce-worker.js';
import { getLocalConfig, setLocalConfig } from '../core/local-config.js';
import { runMigrations } from '../database/migrate.js';

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const URL_ = 'https://cloud.example.rs/api/v1/onboarding/gateways/announce';

describe('fingerprint', () => {
  // The pair comes from cloud-api's own function: locate.service.spec.ts asserts
  // fingerprintOf(sha256Hex('ab' x 32)) === 'H4B5' against the real implementation, so the two
  // sides cannot drift apart without one of the suites failing.
  it('equals what the cloud computes for the same secret', () => {
    expect(fingerprintOf('ab'.repeat(32))).toBe('H4B5');
  });

  it('is read from the stored secret, and absent until one exists', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    expect(readAnnouncementFingerprint(db)).toBeNull();
    setLocalConfig(db, 'announce_secret', 'ab'.repeat(32));
    expect(readAnnouncementFingerprint(db)).toBe('H4B5');
  });
});

describe('AnnounceWorker', () => {
  let db: Database.Database;
  let logger: ReturnType<typeof makeLogger>;
  let linked: boolean;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    logger = makeLogger();
    linked = false;
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function worker(fetchMock: unknown, lan: string[] = ['http://192.168.1.50:3100']) {
    return new AnnounceWorker(
      logger,
      {
        db,
        cloudApiUrl: 'https://cloud.example.rs/',
        lanUrls: () => lan,
        hostname: () => 'KASA-PC',
        isLinked: () => linked,
      },
      fetchMock as any
    );
  }

  it('announces its address under a random id, and keeps the secret the cloud hands back', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(201, { ok: true, secret: 's'.repeat(64) }));
    await worker(fetchMock).tickOnce();

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(URL_);
    const body = JSON.parse(init.body);
    expect(body.announceId).toMatch(/^[0-9a-f]{32}$/);
    expect(body.lanUrls).toEqual(['http://192.168.1.50:3100']);
    expect(body.hostname).toBe('KASA-PC');
    expect(body).not.toHaveProperty('secret');
    expect(getLocalConfig(db, 'announce_id')).toBe(body.announceId);
    expect(getLocalConfig(db, 'announce_secret')).toBe('s'.repeat(64));
  });

  it('repeats the same id and presents the secret, which the cloud then does not return again', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(201, { ok: true, secret: 's'.repeat(64) }))
      .mockResolvedValueOnce(json(201, { ok: true }));
    const w = worker(fetchMock);
    await w.tickOnce();
    await w.tickOnce();

    const first = JSON.parse(fetchMock.mock.calls[0][1].body);
    const second = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(second.announceId).toBe(first.announceId);
    expect(second.secret).toBe('s'.repeat(64));
    expect(getLocalConfig(db, 'announce_secret')).toBe('s'.repeat(64));
  });

  it('takes a new id when the cloud refuses the old one (409), and stores the new pair', async () => {
    setLocalConfig(db, 'announce_id', 'o'.repeat(32));
    setLocalConfig(db, 'announce_secret', 'x'.repeat(64));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(409, { message: 'Ovaj identifikator objave je već u upotrebi.' }))
      .mockResolvedValueOnce(json(201, { ok: true, secret: 'n'.repeat(64) }));
    await worker(fetchMock).tickOnce();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retry = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(retry.announceId).not.toBe('o'.repeat(32));
    expect(retry).not.toHaveProperty('secret');
    expect(getLocalConfig(db, 'announce_id')).toBe(retry.announceId);
    expect(getLocalConfig(db, 'announce_secret')).toBe('n'.repeat(64));
  });

  it('after a crash between id and secret (id stored, no secret) recovers through the 409', async () => {
    setLocalConfig(db, 'announce_id', 'o'.repeat(32));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(409, { message: 'x' }))
      .mockResolvedValueOnce(json(201, { ok: true, secret: 'n'.repeat(64) }));
    await worker(fetchMock).tickOnce();
    expect(getLocalConfig(db, 'announce_secret')).toBe('n'.repeat(64));
  });

  it('never writes the secret to the log', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(json(201, { ok: true, secret: 'S3CR3T'.repeat(10) }));
    const w = worker(fetchMock);
    await w.tickOnce();
    await w.tickOnce();
    const logged = JSON.stringify(
      [logger.info, logger.warn, logger.error, logger.debug].map((f) => f.mock.calls)
    );
    expect(logged).not.toContain('S3CR3T');
  });

  it('logs a failure at warn level and does not throw', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(worker(fetchMock).tickOnce()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('a refusal other than 409 is retried with the same id on the next beat', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(503, { message: 'proxy' }))
      .mockResolvedValueOnce(json(201, { ok: true, secret: 's'.repeat(64) }));
    const w = worker(fetchMock);
    await w.tickOnce();
    await w.tickOnce();
    const a = JSON.parse(fetchMock.mock.calls[0][1].body).announceId;
    const b = JSON.parse(fetchMock.mock.calls[1][1].body).announceId;
    expect(b).toBe(a);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('does not announce an address list the cloud would reject (none found)', async () => {
    const fetchMock = vi.fn();
    await worker(fetchMock, []).tickOnce();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('announces every 30 seconds while unlinked', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(201, { ok: true, secret: 's'.repeat(64) }));
    const w = worker(fetchMock);
    w.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    w.stop();
  });

  it('announce stops after linking', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(201, { ok: true, secret: 's'.repeat(64) }));
    const w = worker(fetchMock);
    w.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    linked = true;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it('starts announcing again if the gateway is unlinked later (revoked)', async () => {
    linked = true;
    const fetchMock = vi.fn().mockResolvedValue(json(201, { ok: true, secret: 's'.repeat(64) }));
    const w = worker(fetchMock);
    w.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).not.toHaveBeenCalled();

    linked = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    w.stop();
  });
});

describe('AnnounceWorker claim code', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });

  function worker(fetchMock: unknown) {
    return new AnnounceWorker(
      makeLogger(),
      {
        db,
        cloudApiUrl: 'https://cloud.example.rs/',
        lanUrls: () => ['http://192.168.1.50:3100'],
        hostname: () => 'KASA-PC',
        isLinked: () => false,
      },
      fetchMock as any
    );
  }
  const future = () => new Date(Date.now() + 10 * 60_000).toISOString();
  const past = () => new Date(Date.now() - 60_000).toISOString();

  it('asks for a claim code when it holds none or an expired one, and stores the answer', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      json(201, {
        ok: true,
        secret: 's'.repeat(64),
        claim: { code: 'ABCD2345', expiresAt: future(), expiresInMs: 600_000 },
      })
    );
    await worker(fetchMock).tickOnce();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).wantClaimCode).toBe(true);
    expect(readClaimCode(db)?.code).toBe('ABCD2345');

    // Expired code: asks again and replaces it.
    setLocalConfig(db, 'claim_expires_at', past());
    expect(readClaimCode(db)).toBeNull();
    const second = vi.fn().mockResolvedValueOnce(
      json(201, {
        ok: true,
        claim: { code: 'WXYZ6789', expiresAt: future(), expiresInMs: 600_000 },
      })
    );
    await worker(second).tickOnce();
    expect(JSON.parse(second.mock.calls[0][1].body).wantClaimCode).toBe(true);
    expect(readClaimCode(db)?.code).toBe('WXYZ6789');
  });

  it('does not ask while its stored code is live', async () => {
    setLocalConfig(db, 'announce_id', 'o'.repeat(32));
    setLocalConfig(db, 'announce_secret', 'x'.repeat(64));
    setLocalConfig(db, 'claim_code', 'ABCD2345');
    setLocalConfig(db, 'claim_expires_at', future());
    const fetchMock = vi.fn().mockResolvedValue(json(201, { ok: true }));
    await worker(fetchMock).tickOnce();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty('wantClaimCode');
    expect(readClaimCode(db)?.code).toBe('ABCD2345');
  });

  it('a fresh announce id clears the stored code', async () => {
    setLocalConfig(db, 'announce_id', 'o'.repeat(32));
    setLocalConfig(db, 'announce_secret', 'x'.repeat(64));
    setLocalConfig(db, 'claim_code', 'OLDOLD22');
    setLocalConfig(db, 'claim_expires_at', future());
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(409, { message: 'x' }))
      .mockResolvedValueOnce(json(201, { ok: true, secret: 'n'.repeat(64) }));
    await worker(fetchMock).tickOnce();
    // The first post presented the live code's id and did not ask; the retry under the new id
    // must ask, because the old code belonged to the old id.
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty('wantClaimCode');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).wantClaimCode).toBe(true);
    expect(readClaimCode(db)).toBeNull();
  });

  it('keeps its own expiry (receive time + expiresInMs), whatever time the cloud clock says', async () => {
    // The cloud's absolute time is already past by this gateway's clock (a gateway clock 20 min
    // fast). Storing it would hide the code at once; the remaining TTL keeps it live.
    const skewed = new Date(Date.now() - 20 * 60_000).toISOString();
    const before = Date.now();
    const fetchMock = vi.fn().mockResolvedValueOnce(
      json(201, {
        ok: true,
        secret: 's'.repeat(64),
        claim: { code: 'ABCD2345', expiresAt: skewed, expiresInMs: 15 * 60_000 },
      })
    );
    await worker(fetchMock).tickOnce();
    const claim = readClaimCode(db);
    expect(claim?.code).toBe('ABCD2345');
    const at = Date.parse(claim!.expiresAt);
    expect(at).toBeGreaterThanOrEqual(before + 15 * 60_000);
    expect(at).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
  });

  it('stores no code whose remaining TTL is missing, non-positive or implausibly long', async () => {
    for (const expiresInMs of [undefined, 0, -5, 'x', 24 * 60 * 60_000]) {
      const fresh = new Database(':memory:');
      runMigrations(fresh);
      db = fresh;
      const fetchMock = vi.fn().mockResolvedValueOnce(
        json(201, {
          ok: true,
          secret: 's'.repeat(64),
          claim: { code: 'ABCD2345', expiresAt: future(), expiresInMs },
        })
      );
      await worker(fetchMock).tickOnce();
      expect(readClaimCode(db)).toBeNull();
    }
  });

  it('remembers that the cloud says it is claimed, and forgets it when the cloud stops saying so', async () => {
    setLocalConfig(db, 'announce_id', 'o'.repeat(32));
    setLocalConfig(db, 'announce_secret', 'x'.repeat(64));
    await worker(vi.fn().mockResolvedValueOnce(json(201, { ok: true, claimed: true }))).tickOnce();
    expect(readClaimPending(db)).toBe(true);
    await worker(vi.fn().mockResolvedValueOnce(json(201, { ok: true }))).tickOnce();
    expect(readClaimPending(db)).toBe(false);
  });

  it('a repeat announce answered with a NEW secret (the row was rebuilt) drops the old code and flag', async () => {
    setLocalConfig(db, 'announce_id', 'o'.repeat(32));
    setLocalConfig(db, 'announce_secret', 'x'.repeat(64));
    setLocalConfig(db, 'claim_code', 'OLDOLD22');
    setLocalConfig(db, 'claim_expires_at', future());
    setLocalConfig(db, 'claim_claimed', '1');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(201, { ok: true, secret: 'n'.repeat(64) }));
    await worker(fetchMock).tickOnce();
    expect(getLocalConfig(db, 'announce_secret')).toBe('n'.repeat(64));
    expect(readClaimCode(db)).toBeNull();
    expect(readClaimPending(db)).toBe(false);
  });

  it('a new secret that arrives with a new code keeps the new code', async () => {
    setLocalConfig(db, 'announce_id', 'o'.repeat(32));
    setLocalConfig(db, 'announce_secret', 'x'.repeat(64));
    setLocalConfig(db, 'claim_code', 'OLDOLD22');
    setLocalConfig(db, 'claim_expires_at', past());
    const fetchMock = vi.fn().mockResolvedValueOnce(
      json(201, {
        ok: true,
        secret: 'n'.repeat(64),
        claim: { code: 'NEWNEW33', expiresAt: future(), expiresInMs: 600_000 },
      })
    );
    await worker(fetchMock).tickOnce();
    expect(readClaimCode(db)?.code).toBe('NEWNEW33');
  });

  it('the same secret repeated keeps the stored code', async () => {
    setLocalConfig(db, 'announce_id', 'o'.repeat(32));
    setLocalConfig(db, 'announce_secret', 'x'.repeat(64));
    setLocalConfig(db, 'claim_code', 'OLDOLD22');
    setLocalConfig(db, 'claim_expires_at', future());
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(201, { ok: true, secret: 'x'.repeat(64) }));
    await worker(fetchMock).tickOnce();
    expect(readClaimCode(db)?.code).toBe('OLDOLD22');
  });
});
