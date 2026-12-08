import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as crypto from 'node:crypto';
import { UpdateWorker, hasTrustedPublicKey } from './update-worker.js';
import { canonicalize, type UpdateManifest } from './update-manifest.js';

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as any;
}

/** Fake better-sqlite3 handle — enough for ReconciliationPreconditionGate's
 *  `.prepare(...).get()` call. No `fiscal_documents` table -> caught and
 *  treated as "nothing pending", per that gate's own doc comment. */
function makeFakeDb() {
  return {
    prepare: () => ({
      get: () => {
        throw new Error('no such table: fiscal_documents');
      },
    }),
  } as any;
}

function generateKeyPairB64() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKeyB64: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    privateKeyB64: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
  };
}

describe('hasTrustedPublicKey', () => {
  it('accepts a real base64 SPKI DER Ed25519 public key', () => {
    const { publicKeyB64 } = generateKeyPairB64();
    expect(hasTrustedPublicKey(publicKeyB64)).toBe(true);
  });

  it('rejects undefined, empty, and malformed keys', () => {
    expect(hasTrustedPublicKey(undefined)).toBe(false);
    expect(hasTrustedPublicKey('')).toBe(false);
    expect(hasTrustedPublicKey('not-a-real-key')).toBe(false);
  });
});

describe('UpdateWorker', () => {
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    logger = makeLogger();
    vi.useFakeTimers();
  });

  it('start() schedules a tick, stop() cancels it, and neither throws without a real network', async () => {
    const fetchFn = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const worker = new UpdateWorker(
      logger,
      {
        deviceId: 'dev-1',
        credential: 'secret',
        updateChannelEndpointUrl: 'http://cloud.example/api/v1/devices/dev-1/update-channel',
        trustedPublicKey: generateKeyPairB64().publicKeyB64,
        installsRoot: '/tmp/does-not-matter-for-this-test',
        currentVersion: '1.0.0',
        intervalMs: 1000,
        db: makeFakeDb(),
        shutdown: vi.fn(),
      },
      fetchFn as any
    );

    worker.start();
    worker.start(); // second start() is a no-op, not a second timer
    await vi.advanceTimersByTimeAsync(1000);
    // The tick's fetch failure must be swallowed (logged), never thrown out
    // of the timer callback — this is the whole point of mirroring
    // HeartbeatWorker's resilience discipline.
    expect(logger.error).not.toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.anything() }),
      'Update tick threw unexpectedly'
    );

    worker.stop();
    worker.stop(); // second stop() is a no-op too
  });

  it('tickOnce() resolves up_to_date when the endpoint reports no newer version', async () => {
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ channel: 'stable', latestVersion: '1.0.0' }), // same as currentVersion
    });
    const worker = new UpdateWorker(
      logger,
      {
        deviceId: 'dev-1',
        credential: 'secret',
        updateChannelEndpointUrl: 'http://cloud.example/api/v1/devices/dev-1/update-channel',
        trustedPublicKey: generateKeyPairB64().publicKeyB64,
        installsRoot: '/tmp/does-not-matter-for-this-test',
        currentVersion: '1.0.0',
        db: makeFakeDb(),
        shutdown: vi.fn(),
      },
      fetchFn as any
    );

    const outcome = await worker.tickOnce();
    expect(outcome).toEqual({ status: 'up_to_date' });
    expect(fetchFn).toHaveBeenCalledTimes(1); // only the info-provider call, no manifest/bundle fetch
  });

  it('tickOnce() reports a failed outcome (via the logging reporter) when the manifest signature is wrong', async () => {
    const { publicKeyB64 } = generateKeyPairB64();
    const wrongSigner = generateKeyPairB64(); // different keypair -> signature won't verify

    const manifestPayload = {
      version: '1.1.0',
      channel: 'stable' as const,
      bundleUrl: 'http://cloud.example/bundle.zip',
      bundleSha256: 'x'.repeat(64),
      publishedAt: new Date().toISOString(),
      keyId: 'key-1',
    };
    const signature = crypto
      .sign(
        null,
        Buffer.from(canonicalize(manifestPayload), 'utf8'),
        crypto.createPrivateKey({
          key: Buffer.from(wrongSigner.privateKeyB64, 'base64'),
          format: 'der',
          type: 'pkcs8',
        })
      )
      .toString('base64');
    const manifest: UpdateManifest = { ...manifestPayload, signature };

    const fetchFn = vi
      .fn()
      // 1: update-channel info
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ channel: 'stable', latestVersion: '1.1.0' }),
      })
      // 2: manifest.json
      .mockResolvedValueOnce({ ok: true, json: async () => manifest });

    const worker = new UpdateWorker(
      logger,
      {
        deviceId: 'dev-1',
        credential: 'secret',
        updateChannelEndpointUrl: 'http://cloud.example/api/v1/devices/dev-1/update-channel',
        trustedPublicKey: publicKeyB64, // does NOT match wrongSigner
        installsRoot: '/tmp/does-not-matter-for-this-test',
        currentVersion: '1.0.0',
        db: makeFakeDb(),
        shutdown: vi.fn(),
      },
      fetchFn as any
    );

    const outcome = await worker.tickOnce();
    expect(outcome).toMatchObject({
      status: 'failed',
      reason: 'manifest signature verification failed',
      rolledBack: false,
    });
    // Bundle download must never be attempted once the signature fails.
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});
