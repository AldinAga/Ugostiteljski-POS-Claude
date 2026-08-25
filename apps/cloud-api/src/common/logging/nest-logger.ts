import { createRootLogger, loggerOptionsFromEnv } from './logger.factory';
import { PinoLoggerService } from './pino-logger.service';

/**
 * Builds the `LoggerService` handed to `NestFactory.create({ logger })`.
 *
 * Kept as a one-liner in its own module so main.ts stays a wiring file and the
 * factory + adapter stay independently unit-testable (neither needs a Nest app
 * or a running process to exercise).
 */
export function createNestLogger(env: NodeJS.ProcessEnv = process.env): PinoLoggerService {
  return new PinoLoggerService(createRootLogger(loggerOptionsFromEnv(env)));
}
