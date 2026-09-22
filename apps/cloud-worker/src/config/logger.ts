import pino from 'pino';
import { env } from './index.js';

// ADR-0022: "secret VALUE never appears in application logs" is enforcement,
// not convention. resolveWorkerSecrets() (bootstrap/resolve-secrets.ts)
// merges these into process.env / env as plain strings -- env vars have to
// be strings, so they cannot be wrapped in SecretString the way an
// in-memory value can. Pino's `redact` option is the enforcement layer for
// this process instead: any log call that accidentally includes one of
// these keys, at any of the listed shapes, gets '[Redacted]' instead of the
// real value, regardless of which code path produced the log line.
const SECRET_KEYS = [
  'DATABASE_URL',
  'REDIS_URL',
  'REDIS_PASSWORD',
  'EXPO_ACCESS_TOKEN',
  'EMAIL_API_TOKEN',
] as const;

export const REDACT_PATHS: string[] = SECRET_KEYS.flatMap((key) => [key, `env.${key}`]);

/**
 * Logger instance for the worker service
 */
export const logger = pino({
  level: env.LOG_LEVEL,
  transport: env.LOG_PRETTY
    ? {
        target: 'pino-pretty',
        options: {
          colorize: true,
          translateTime: 'SYS:standard',
          ignore: 'pid,hostname',
        },
      }
    : undefined,
  redact: { paths: REDACT_PATHS, censor: '[Redacted]' },
  formatters: {
    level: (label) => ({ level: label }),
  },
  serializers: {
    error: pino.stdSerializers.err,
  },
});

/**
 * Create a child logger with additional context
 */
export function createLogger(context: Record<string, unknown>) {
  return logger.child(context);
}
