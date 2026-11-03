import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaimWatcher } from './claim-watcher.js';
import { setLocalConfig } from '../core/local-config.js';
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

const SECRET = 'SeCrEtSeCrEt'.repeat(5);
const CLAIM = 'QQ22ZZ33';
const PAIRED = 'PAIR5678';

describe('ClaimWatcher', () => {
  let db: Database.Database;
  let logger: ReturnType<typeof makeLogger>;
  let linked: boolean;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    logger = makeLogger();
    linked = false;
    setLocalConfig(db, 'announce_id', 'a'.repeat(32));
    setLocalConfig(db, 'announce_secret', SECRET);
  });

  function liveCode() {
    setLocalConfig(db, 'claim_code', CLAIM);
    setLocalConfig(db, 'claim_expires_at', new Date(Date.now() + 600_000).toISOString());
  }
  function watcher(fetchMock: unknown, link: (c: string) => Promise<void>) {
    return new ClaimWatcher(
      logger,
      { db, cloudApiUrl: 'https://cloud.example.rs/', isLinked: () => linked, link },
      fetchMock as any
    );
  }

  it('does nothing while linked or without a live code', async () => {
    const fetchMock = vi.fn();
    const link = vi.fn();
    await watcher(fetchMock, link).tickOnce(); // no code
    liveCode();
    linked = true;
    await watcher(fetchMock, link).tickOnce(); // linked
    expect(fetchMock).not.toHaveBeenCalled();
    expect(link).not.toHaveBeenCalled();
  });

  it('on { claimed: true, code } calls link(code) once and stops polling while that link runs', async () => {
    liveCode();
    let release!: () => void;
    const link = vi.fn().mockImplementation(() => new Promise<void>((r) => (release = r)));
    const fetchMock = vi.fn().mockResolvedValue(json(200, { claimed: true, code: PAIRED }));
    const w = watcher(fetchMock, link);

    const first = w.tickOnce();
    await vi.waitFor(() => expect(link).toHaveBeenCalledTimes(1));
    expect(link).toHaveBeenCalledWith(PAIRED);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://cloud.example.rs/api/v1/devices/gateway-claims/status');
    expect(JSON.parse(init.body)).toEqual({ announceId: 'a'.repeat(32), secret: SECRET });

    await w.tickOnce(); // link still running: no second poll, no second link
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(link).toHaveBeenCalledTimes(1);
    release();
    await first;
  });

  it('keeps polling while not claimed', async () => {
    liveCode();
    const link = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue(json(200, { claimed: false }));
    const w = watcher(fetchMock, link);
    await w.tickOnce();
    await w.tickOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(link).not.toHaveBeenCalled();
  });

  it('a claim made in the code last seconds still links: it keeps polling on the claimed flag', async () => {
    // The owner typed the code just before it ran out; by the time the announce said "claimed"
    // the local code had expired. No new code is ever minted for a claimed announcement.
    setLocalConfig(db, 'claim_code', CLAIM);
    setLocalConfig(db, 'claim_expires_at', new Date(Date.now() - 1000).toISOString());
    setLocalConfig(db, 'claim_claimed', '1');
    const link = vi.fn().mockResolvedValue(undefined);
    const fetchMock = vi.fn().mockResolvedValue(json(200, { claimed: true, code: PAIRED }));
    await watcher(fetchMock, link).tickOnce();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(link).toHaveBeenCalledWith(PAIRED);
  });

  it('polls on the claimed flag even with no code stored at all', async () => {
    setLocalConfig(db, 'claim_claimed', '1');
    const fetchMock = vi.fn().mockResolvedValue(json(200, { claimed: false }));
    await watcher(fetchMock, vi.fn()).tickOnce();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does nothing with an expired stored code', async () => {
    setLocalConfig(db, 'claim_code', CLAIM);
    setLocalConfig(db, 'claim_expires_at', new Date(Date.now() - 1000).toISOString());
    const fetchMock = vi.fn();
    await watcher(fetchMock, vi.fn()).tickOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not hold the shared guard during a poll that finds nothing claimed', async () => {
    liveCode();
    const { tryBeginLink } = await import('../bootstrap/cloud-link.js');
    let answer!: (r: Response) => void;
    const fetchMock = vi.fn().mockImplementation(() => new Promise<Response>((r) => (answer = r)));
    const w = new ClaimWatcher(
      logger,
      {
        db,
        cloudApiUrl: 'https://cloud.example.rs/',
        isLinked: () => false,
        link: vi.fn(),
        beginLink: tryBeginLink,
      },
      fetchMock as any
    );
    const tick = w.tickOnce();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // A typed code arriving mid-poll can take the guard.
    const mine = tryBeginLink();
    expect(mine).not.toBeNull();
    mine!();
    answer(json(200, { claimed: false }));
    await tick;
  });

  it('leaves a claim for a later tick when a typed code holds the shared guard', async () => {
    liveCode();
    const link = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue(json(200, { claimed: true, code: PAIRED }));
    const w = new ClaimWatcher(
      logger,
      {
        db,
        cloudApiUrl: 'https://cloud.example.rs/',
        isLinked: () => false,
        link,
        beginLink: () => null,
      },
      fetchMock as any
    );
    await w.tickOnce();
    expect(link).not.toHaveBeenCalled();
  });

  it('backs off after a non-OK status answer', async () => {
    liveCode();
    const fetchMock = vi.fn().mockResolvedValue(json(500, { message: 'x' }));
    const w = watcher(fetchMock, vi.fn());
    await w.tickOnce();
    await w.tickOnce();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('releases the shared guard when the tick ends', async () => {
    liveCode();
    const release = vi.fn();
    const w = new ClaimWatcher(
      logger,
      {
        db,
        cloudApiUrl: 'https://cloud.example.rs/',
        isLinked: () => false,
        link: vi.fn(),
        beginLink: () => release,
      },
      vi.fn().mockResolvedValue(json(200, { claimed: true, code: PAIRED })) as any
    );
    await w.tickOnce();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('backs off after a failed link instead of polling again at once', async () => {
    liveCode();
    vi.useFakeTimers();
    try {
      const link = vi.fn().mockRejectedValue(new Error('boom'));
      const fetchMock = vi
        .fn()
        .mockImplementation(async () => json(200, { claimed: true, code: PAIRED }));
      const w = watcher(fetchMock, link);
      await w.tickOnce();
      await w.tickOnce(); // inside the backoff: no poll, no new pairing row
      expect(fetchMock).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 31_000);
      await w.tickOnce();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failed link is retried once the backoff has passed', async () => {
    liveCode();
    const link = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(undefined);
    const fetchMock = vi
      .fn()
      .mockImplementation(async () => json(200, { claimed: true, code: PAIRED }));
    const w = new ClaimWatcher(
      logger,
      {
        db,
        cloudApiUrl: 'https://cloud.example.rs/',
        isLinked: () => false,
        link,
        failureBackoffMs: 0,
      },
      fetchMock as any
    );
    await expect(w.tickOnce()).resolves.toBeUndefined();
    await w.tickOnce();
    expect(link).toHaveBeenCalledTimes(2);
  });

  it('never logs the secret or the code', async () => {
    liveCode();
    const link = vi.fn().mockRejectedValue(new Error(`failed for ${PAIRED}`));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(200, { claimed: true, code: PAIRED }))
      .mockResolvedValueOnce(json(500, { message: 'x' }))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const w = watcher(fetchMock, link);
    await w.tickOnce();
    await w.tickOnce();
    await w.tickOnce();
    const logged = JSON.stringify(
      [logger.info, logger.warn, logger.error, logger.debug].map((f) => f.mock.calls)
    );
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain(CLAIM);
    expect(logged).not.toContain(PAIRED);
  });
});
