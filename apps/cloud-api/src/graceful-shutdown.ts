/**
 * Clean exit on SIGTERM/SIGINT.
 *
 * Nest's enableShutdownHooks() closes the app and then re-raises the same signal on the process
 * (process.kill(pid, signal)), so the container exits with 143 on EVERY stop and the NAS reports
 * "stopped unexpectedly" on each rolling deploy. Here we close the app ourselves and exit 0.
 *
 * app.close() runs the same lifecycle hooks (OnModuleDestroy, BeforeApplicationShutdown,
 * OnApplicationShutdown: BullMQ, DB pool); none of them read the signal argument. A failed close or
 * a close that outlives the timeout exits 1, with a log line saying why. The default timeout sits
 * below Docker's 10 s SIGTERM-to-SIGKILL grace period.
 */
export interface ClosableApp {
  close(): Promise<void>;
}

export interface ShutdownOptions {
  timeoutMs?: number;
  /** Runs after app.close(), e.g. flushing OpenTelemetry. Failures are logged, not fatal. */
  flush?: () => Promise<void>;
  exit?: (code: number) => void;
  log?: { log(msg: string): void; error(msg: string): void };
}

export function installGracefulShutdown(
  app: ClosableApp,
  {
    timeoutMs = 8000,
    flush,
    exit = (code) => process.exit(code),
    log = console as unknown as NonNullable<ShutdownOptions['log']>,
  }: ShutdownOptions = {}
): (signal: string) => Promise<void> {
  let started = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (started) return;
    started = true;
    log.log(`${signal} received, shutting down`);

    const timer = setTimeout(() => {
      log.error(`Shutdown did not finish within ${timeoutMs} ms, forcing exit 1`);
      exit(1);
    }, timeoutMs);
    timer.unref();

    try {
      await app.close();
      if (flush) {
        await flush().catch((err) => log.error(`Flush failed during shutdown: ${String(err)}`));
      }
      clearTimeout(timer);
      log.log('Shutdown complete');
      exit(0);
    } catch (err) {
      clearTimeout(timer);
      log.error(
        `Shutdown failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`
      );
      exit(1);
    }
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
  return shutdown;
}
