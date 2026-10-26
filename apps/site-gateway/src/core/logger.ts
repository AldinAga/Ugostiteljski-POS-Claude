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

/**
 * Per-device secrets that flow through request handlers rather than config: a terminal's
 * plaintext credential, its cloud locator token and a one-time WebSocket ticket. Redacted bare
 * and one level down (a logged body or result), wherever a log call puts them by mistake.
 */
const DEVICE_SECRET_KEYS = ['credential', 'locatorToken', 'ticket'] as const;

export const REDACT_PATHS: string[] = [
  ...SECRET_KEYS.flatMap((key) => [key, `config.${key}`]),
  ...DEVICE_SECRET_KEYS.flatMap((key) => [key, `*.${key}`]),
];

/** Query parameters whose value is a secret: tickets, pairing codes, tokens. */
const SECRET_QUERY_PARAMS = new Set([
  'ticket',
  'code',
  'kod',
  'token',
  'locatortoken',
  'credential',
]);

/**
 * A request URL as it may be logged: every secret-bearing query value is replaced. The KDS socket
 * carries its single-use ticket in `?ticket=`, so a raw URL in a log line would hand it out.
 */
export function redactUrl(url: string | undefined): string {
  if (!url) return '';
  const q = url.indexOf('?');
  if (q === -1) return url;
  const params = new URLSearchParams(url.slice(q + 1));
  for (const name of [...params.keys()]) {
    if (SECRET_QUERY_PARAMS.has(name.toLowerCase())) params.set(name, '[Redacted]');
  }
  return `${url.slice(0, q)}?${params.toString()}`;
}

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
