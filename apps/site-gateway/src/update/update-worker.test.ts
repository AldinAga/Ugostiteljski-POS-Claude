import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as crypto from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import AdmZip from 'adm-zip';
import { UpdateWorker, hasTrustedPublicKey } from './update-worker.js';
import { canonicalize, signManifestPayload, type UpdateManifest } from './update-manifest.js';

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
        updateChannelEndpointUrl: 'https://cloud.example/api/v1/devices/dev-1/update-channel',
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
        updateChannelEndpointUrl: 'https://cloud.example/api/v1/devices/dev-1/update-channel',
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
      bundleUrl: 'https://cloud.example/bundle.zip',
      bundleSha256: 'x'.repeat(64),
      bundleBytes: 1024,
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
        updateChannelEndpointUrl: 'https://cloud.example/api/v1/devices/dev-1/update-channel',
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

describe('UpdateWorker bundle handling', () => {
  let root: string;
  let logger: ReturnType<typeof makeLogger>;
  let keys: ReturnType<typeof generateKeyPairB64>;

  beforeEach(async () => {
    vi.useRealTimers();
    logger = makeLogger();
    keys = generateKeyPairB64();
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'update-worker-test-'));
  });

  afterEach(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  function zipOf(entries: Record<string, string>): Buffer {
    const zip = new AdmZip();
    for (const [name, body] of Object.entries(entries)) zip.addFile(name, Buffer.from(body));
    // addFile() sanitises '../'; a hostile zip is built by renaming the entry afterwards.
    for (const e of zip.getEntries()) if (e.entryName === 'evil.txt') e.entryName = '../evil.txt';
    return zip.toBuffer();
  }

  function bundleResponse(
    bytes: Buffer,
    opts: { contentLength?: string | null; chunks?: number } = {}
  ) {
    const cl = opts.contentLength === undefined ? String(bytes.length) : opts.contentLength;
    const half = Math.floor(bytes.length / (opts.chunks ?? 1)) || bytes.length;
    return {
      ok: true,
      headers: { get: (h: string) => (h.toLowerCase() === 'content-length' ? cl : null) },
      body: (async function* () {
        for (let i = 0; i < bytes.length; i += half) yield bytes.subarray(i, i + half);
      })(),
    };
  }

  /** Runs one tick against fakes: info -> signed manifest -> the given bundle response. */
  async function tick(
    bundle: ReturnType<typeof bundleResponse>,
    manifestOverrides: Record<string, unknown> = {},
    bytesForManifest?: Buffer
  ) {
    const zipBytes = bytesForManifest ?? Buffer.from('x');
    const payload = {
      version: '1.1.0',
      channel: 'stable' as const,
      bundleUrl: 'https://cdn.example/bundle.zip',
      bundleSha256: crypto.createHash('sha256').update(zipBytes).digest('hex'),
      bundleBytes: zipBytes.length,
      publishedAt: new Date().toISOString(),
      keyId: 'k',
      ...manifestOverrides,
    };
    const manifest = {
      ...payload,
      signature: signManifestPayload(payload as any, keys.privateKeyB64),
    } as UpdateManifest;
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ channel: 'stable', latestVersion: '1.1.0' }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => manifest })
      .mockResolvedValueOnce(bundle);
    const worker = new UpdateWorker(
      logger,
      {
        deviceId: 'dev-1',
        credential: 'secret',
        updateChannelEndpointUrl: 'https://cloud.example/api/v1/devices/dev-1/update-channel',
        trustedPublicKey: keys.publicKeyB64,
        installsRoot: root,
        currentVersion: '1.0.0',
        db: makeFakeDb(),
        shutdown: vi.fn(),
      },
      fetchFn as any
    );
    return { outcome: await worker.tickOnce(), fetchFn };
  }

  const stagingEntries = async () =>
    fsp.readdir(path.join(root, 'staging')).catch(() => [] as string[]);

  it('refuses a plain-http update-channel endpoint before sending the credential', async () => {
    const fetchFn = vi.fn();
    const worker = new UpdateWorker(
      logger,
      {
        deviceId: 'dev-1',
        credential: 'secret',
        updateChannelEndpointUrl: 'http://cloud.example/api/v1/devices/dev-1/update-channel',
        trustedPublicKey: keys.publicKeyB64,
        installsRoot: root,
        currentVersion: '1.0.0',
        db: makeFakeDb(),
        shutdown: vi.fn(),
      },
      fetchFn as any
    );

    expect(await worker.tickOnce()).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({ message: expect.stringMatching(/https/) }),
      }),
      expect.any(String)
    );
  });

  it('accepts a plain-http localhost endpoint (dev)', async () => {
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ channel: 'stable', latestVersion: '1.0.0' }),
    });
    const worker = new UpdateWorker(
      logger,
      {
        deviceId: 'dev-1',
        credential: 'secret',
        updateChannelEndpointUrl: 'http://localhost:3000/api/v1/devices/dev-1/update-channel',
        trustedPublicKey: keys.publicKeyB64,
        installsRoot: root,
        currentVersion: '1.0.0',
        db: makeFakeDb(),
        shutdown: vi.fn(),
      },
      fetchFn as any
    );
    expect(await worker.tickOnce()).toEqual({ status: 'up_to_date' });
  });

  it('rejects a Content-Length that differs from the signed bundleBytes, unpacking nothing', async () => {
    const zip = zipOf({ 'a.txt': 'hi' });
    const { outcome } = await tick(
      bundleResponse(zip, { contentLength: String(zip.length + 1) }),
      {},
      zip
    );
    expect(outcome).toMatchObject({
      status: 'failed',
      reason: expect.stringMatching(/Content-Length .* does not match manifest bundleBytes/),
    });
    expect(await stagingEntries()).toEqual([]);
  });

  it('stops reading a body longer than the signed bundleBytes', async () => {
    const zip = zipOf({ 'a.txt': 'hi' });
    const longer = Buffer.concat([zip, Buffer.alloc(50)]);
    const { outcome } = await tick(bundleResponse(longer, { contentLength: null }), {}, zip);
    expect(outcome).toMatchObject({
      status: 'failed',
      reason: expect.stringMatching(/exceeds manifest bundleBytes/),
    });
    expect(await stagingEntries()).toEqual([]);
  });

  it('rejects a body shorter than the signed bundleBytes', async () => {
    const zip = zipOf({ 'a.txt': 'hi there' });
    const { outcome } = await tick(
      bundleResponse(zip.subarray(0, 10), { contentLength: null }),
      {},
      zip
    );
    expect(outcome).toMatchObject({
      status: 'failed',
      reason: expect.stringMatching(/bundle body is 10 B/),
    });
  });

  it('refuses a zip entry that escapes the staging folder and cleans up', async () => {
    const zip = zipOf({ 'evil.txt': 'pwn' });
    const { outcome } = await tick(bundleResponse(zip), {}, zip);
    expect(outcome).toMatchObject({
      status: 'failed',
      reason: expect.stringMatching(/escapes the target folder/),
    });
    await expect(fsp.stat(path.join(root, 'staging', 'evil.txt'))).rejects.toThrow();
    await expect(fsp.stat(path.join(root, 'evil.txt'))).rejects.toThrow();
    expect(await stagingEntries()).toEqual([]);
  });

  it('leaves no staging folder behind after a bundle that unpacked fine but cannot be installed', async () => {
    const zip = zipOf({ 'readme.txt': 'not a real bundle' });
    // Fresh root: no current install to roll back to, so the manager stops after unpacking.
    const { outcome } = await tick(bundleResponse(zip), {}, zip);
    expect(outcome).toMatchObject({
      status: 'failed',
      reason: 'no current version to roll back to',
    });
    expect(await stagingEntries()).toEqual([]);
  });
});
