// The service entry point (WinSW runs current\dist\boot.js). Deliberately tiny: see guarded-start.ts.
import { guardedStart, resolveInstallsRoot } from './update/guarded-start.js';
import { RESTART_EXIT_CODE } from './core/shutdown.js';
import type { Logger } from './core/logger.js';

// pino is an application dependency and may be exactly what a broken update lacks.
const log =
  (level: string) =>
  (...args: unknown[]) =>
    console.error(`[${level}]`, ...args);
const logger = {
  info: log('info'),
  warn: log('warn'),
  error: log('error'),
  debug: () => {},
} as unknown as Logger;

guardedStart({
  installsRoot: await resolveInstallsRoot(),
  logger,
  restart: () => process.exit(RESTART_EXIT_CODE),
  loadMain: async () => (await import('./main.js')).bootstrap,
}).catch((err) => {
  console.error('Failed to start gateway:', err);
  process.exit(1);
});
