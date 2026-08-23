import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HeartbeatWorker } from './heartbeat-worker.js';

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

  it('sends a heartbeat on every timer tick once started', async () => {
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
    expect(fetchMock).not.toHaveBeenCalled(); // no immediate beat on start()

    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    worker.stop();
    await vi.advanceTimersByTimeAsync(10000);
    expect(fetchMock).toHaveBeenCalledTimes(2); // no more beats after stop()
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
    await vi.advanceTimersByTimeAsync(1000);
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

    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    worker.stop();
  });
});
