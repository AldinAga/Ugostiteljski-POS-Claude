import { spawn } from 'node:child_process';
import * as path from 'node:path';
import { installGracefulShutdown } from './graceful-shutdown';

const logger = () => ({ log: jest.fn(), error: jest.fn() });

describe('installGracefulShutdown (unit)', () => {
  afterEach(() => {
    process.removeAllListeners('SIGTERM');
    process.removeAllListeners('SIGINT');
  });

  it('closes the app, flushes, then exits 0', async () => {
    const order: string[] = [];
    const exit = jest.fn();
    const sd = installGracefulShutdown(
      { close: async () => void order.push('close') },
      { exit, flush: async () => void order.push('flush'), log: logger() }
    );
    await sd('SIGTERM');
    expect(order).toEqual(['close', 'flush']);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('exits 1 with a log line when close fails', async () => {
    const exit = jest.fn();
    const log = logger();
    const sd = installGracefulShutdown(
      {
        close: async () => {
          throw new Error('pool closed twice');
        },
      },
      { exit, log }
    );
    await sd('SIGTERM');
    expect(exit).toHaveBeenCalledWith(1);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('pool closed twice'));
  });

  it('a failing flush is logged but does not turn a clean close into exit 1', async () => {
    const exit = jest.fn();
    const log = logger();
    const sd = installGracefulShutdown(
      { close: async () => undefined },
      {
        exit,
        log,
        flush: async () => {
          throw new Error('collector down');
        },
      }
    );
    await sd('SIGTERM');
    expect(exit).toHaveBeenCalledWith(0);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('collector down'));
  });

  it('a close that never finishes is forced to exit 1 after the timeout', async () => {
    jest.useFakeTimers();
    try {
      const exit = jest.fn();
      const log = logger();
      const sd = installGracefulShutdown(
        { close: () => new Promise<void>(() => undefined) },
        { exit, log, timeoutMs: 8000 }
      );
      void sd('SIGTERM');
      await jest.advanceTimersByTimeAsync(8001);
      expect(exit).toHaveBeenCalledWith(1);
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('8000 ms'));
    } finally {
      jest.useRealTimers();
    }
  });

  it('a second signal does not run the shutdown twice', async () => {
    const close = jest.fn(async () => undefined);
    const exit = jest.fn();
    const sd = installGracefulShutdown({ close }, { exit, log: logger() });
    await sd('SIGTERM');
    await sd('SIGINT');
    expect(close).toHaveBeenCalledTimes(1);
  });
});

// SIGTERM is not a real signal on Windows (child.kill terminates the process), so the real-process
// proof runs on Linux, i.e. in CI.
const linuxOnly = process.platform === 'win32' ? describe.skip : describe;

linuxOnly('graceful shutdown with a real process', () => {
  const fixture = path.join(__dirname, '..', 'test', 'fixtures', 'shutdown-child.ts');

  function run(mode: string): Promise<{ code: number | null; signal: string | null; out: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', fixture, mode],
        {
          cwd: path.join(__dirname, '..'),
          env: { ...process.env, TS_NODE_PROJECT: 'tsconfig.json' },
        }
      );
      let out = '';
      child.stdout.on('data', (d) => {
        out += d;
        if (out.includes('READY') && !child.killed) child.kill('SIGTERM');
      });
      child.on('error', reject);
      child.on('exit', (code, signal) => resolve({ code, signal, out }));
    });
  }

  it('the old wiring (enableShutdownHooks) exits non-zero: the defect this fixes', async () => {
    const r = await run('legacy');
    expect(r.out).toContain('HOOK_RAN');
    expect(r.code === 0).toBe(false);
  }, 30000);

  it('SIGTERM runs the shutdown hooks and exits 0', async () => {
    const r = await run('clean');
    expect(r.out).toContain('HOOK_RAN');
    expect(r.signal).toBeNull();
    expect(r.code).toBe(0);
  }, 30000);

  it('a hung close is cut off and exits 1', async () => {
    const r = await run('hang');
    expect(r.code).toBe(1);
  }, 30000);
});
