import pino from 'pino';
import type { Config } from '../config/index.js';

// ADR-0022: "secret VALUE never appears in application logs" is enforcement,
// not convention. resolveGatewaySecrets() (bootstrap/resolve-secrets.ts)
// merges these into process.env / Config as plain strings -- env vars have
// to be strings, so they cannot be wrapped in SecretString the way an
// in-memory value can. Pino's own `redact` option is the enforcement layer
// for this process instead: any log call that accidentally includes one of
// these keys, at any of the listed shapes, gets '[Redacted]' instead of the
// real value, regardless of which code path produced the log line.
//
// Both the bare key (a value logged directly) and the `config.<KEY>` shape
// (main.ts logs `{ config: {...} }` at startup) are listed, since pino
// redact paths do not implicitly cover nested occurrences of a bare key.
const SECRET_KEYS = [
  'DEVICE_CREDENTIAL',
  'GATEWAY_ADMIN_TOKEN',
  'CENTRAL_ADMIN_ROOT_KEYSET',
  'EMPLOYEE_ASSERTION_PUBLIC_KEY',
  'UPDATE_TRUSTED_PUBLIC_KEY',
] as const;

export const REDACT_PATHS: string[] = SECRET_KEYS.flatMap((key) => [key, `config.${key}`]);

export function createLogger(config: Config): pino.Logger {
  const isProduction = config.NODE_ENV === 'production';

  const transport = isProduction
    ? undefined
    : {
        target: 'pino-pretty',
        options: {
          colorize: true,
          translateTime: 'SYS:standard',
          ignore: 'pid,hostname',
        },
      };

  return pino({
    level: config.LOG_LEVEL || 'info',
    transport,
    redact: { paths: REDACT_PATHS, censor: '[Redacted]' },
    formatters: {
      level: (label) => ({ level: label }),
    },
    serializers: {
      err: pino.stdSerializers.err,
      error: pino.stdSerializers.err,
    },
  });
}

export type Logger = pino.Logger;
