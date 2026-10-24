import pino from 'pino';
import { trace } from '@opentelemetry/api';
import { redactLogObject } from './redaction';

/**
 * Builds the root pino logger for cloud-api.
 *
 * ─── Why pino ────────────────────────────────────────────────────────────────
 * Not a new dependency for this monorepo: cloud-worker
 * (apps/cloud-worker/src/config/logger.ts) and site-gateway
 * (apps/site-gateway/src/core/logger.ts) are both already on pino + pino-pretty
 * and both already use exactly this `formatters.level` + `pino-pretty` shape.
 * cloud-api was the odd one out, emitting Nest's human-formatted text to stdout
 * where a log aggregator can only treat it as an opaque line. The base fields
 * and the pretty-transport options below deliberately mirror the other two so
 * one Loki/ES query works across all three services.
 *
 * ─── The emitted JSON record ─────────────────────────────────────────────────
 *   {
 *     "level":         "info" | "warn" | "error" | "debug" | "trace" | "fatal",
 *     "time":          "2026-08-24T18:30:26.123Z",   // ISO-8601, not epoch ms
 *     "service":       "cloud-api",
 *     "env":           "production",                 // APP_ENV
 *     "version":       "1.4.0",                      // BUILD_VERSION
 *     "commit":        "9f2c1ab",                    // BUILD_COMMIT
 *     "context":       "HTTP",                       // Nest logger context
 *     "traceId":       "…", "spanId": "…",           // when a span is active
 *     "msg":           "GET /api/v1/orders 200 12ms",
 *     …call-site fields (correlationId, tenantId, statusCode, durationMs, …),
 *     "err": { "type": "QueryFailedError", "message": "…", "stack": "…" }
 *   }
 *
 * `time` is ISO-8601 rather than pino's default epoch-millis integer: every
 * aggregator parses ISO without configuration, and `docker logs` stays readable
 * if the pretty transport is off. `level` is the label, not pino's numeric
 * level, for the same reason (and this matches cloud-worker/site-gateway).
 *
 * ─── APP_ENV gating ──────────────────────────────────────────────────────────
 * Follows the established convention in this codebase (auth.module.ts,
 * delivery-secret-encryption.service.ts): behaviour differs on APP_ENV, and the production
 * path fails loudly rather than silently degrading.
 *
 *   development           → pino-pretty, colourized, human-readable
 *   test / staging / prod → newline-delimited JSON on stdout
 *
 * `test` gets JSON, not pretty, for two reasons: the e2e suite sets
 * APP_ENV=test (test/setup-e2e.ts) and pino-pretty runs as a worker-thread
 * transport, which jest cannot tear down cleanly and which would show up as
 * open handles; and CI log output should be machine-readable like production's.
 *
 * The loud production failure is LOG_PRETTY=true with APP_ENV=production: that
 * combination silently destroys every field-level query in the aggregator (the
 * exact defect this module exists to fix) while looking like it works, so it is
 * refused at construction time rather than honoured.
 */

export type AppEnv = 'development' | 'staging' | 'production' | 'test';

export interface LoggerFactoryOptions {
  appEnv: AppEnv;
  /** pino level. Mirrors LOG_LEVEL, already validated by config.schema.ts. */
  logLevel: string;
  /** Raw LOG_PRETTY env value, if set. Only meaningful outside production. */
  logPretty?: string;
  version?: string;
  commit?: string;
  /** Test seam: write somewhere other than stdout. Disables the pretty transport. */
  destination?: pino.DestinationStream;
}

export const SERVICE_NAME = 'cloud-api';

export function shouldUsePrettyTransport(appEnv: AppEnv, logPretty?: string): boolean {
  if (appEnv === 'production') {
    if (logPretty === 'true') {
      // Fail closed, same posture as JWT_SECRET/DELIVERY_SECRET_ENCRYPTION_KEY in
      // production: a misconfiguration that quietly makes production logs
      // unqueryable is worse than a refusal to boot, because nobody notices
      // until they need the logs during an incident.
      throw new Error(
        'LOG_PRETTY=true is not allowed with APP_ENV=production — pretty-printed logs are not ' +
          'machine-parseable and would silently break field-level querying in the log aggregator. ' +
          'Unset LOG_PRETTY (or set it to false) in production.'
      );
    }
    return false;
  }

  // Outside production LOG_PRETTY is an explicit override in both directions;
  // absent it, only development gets the human-readable transport.
  if (logPretty === 'true') return true;
  if (logPretty === 'false') return false;
  return appEnv === 'development';
}

export function createRootLogger(options: LoggerFactoryOptions): pino.Logger {
  const { appEnv, logLevel, logPretty, version, commit, destination } = options;

  const pretty = destination ? false : shouldUsePrettyTransport(appEnv, logPretty);

  const pinoOptions: pino.LoggerOptions = {
    level: logLevel,
    base: {
      service: SERVICE_NAME,
      env: appEnv,
      ...(version ? { version } : {}),
      ...(commit ? { commit } : {}),
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
      // Single choke point for redaction. pino calls this for every logged
      // object (but NOT for `msg` — the Nest adapter scrubs the message text
      // separately, see PinoLoggerService).
      //
      // pino's own `redact.paths` option was rejected on purpose: it needs
      // literal paths known up front (`req.headers.authorization`) and its
      // wildcards only match a single level, so it cannot cover a secret
      // nested at an unpredictable depth inside a serialized error — which is
      // precisely where the leaks this change is guarding against would come
      // from. See redaction.ts for the allowlist/denylist split.
      log: (obj) => redactLogObject(obj) as Record<string, unknown>,
    },
    // Identity, on purpose. pino applies `formatters.log` BEFORE `serializers`,
    // so by the time this runs `redactLogObject` has already turned the Error
    // into a redacted `{ type, message, stack, …ownProps }` plain object.
    // Letting pino's default `err` serializer run on that plain object would
    // overwrite `type` with the *serialized object's* constructor name
    // ("Object"), silently destroying the error class name — the single most
    // useful field for grouping errors in an aggregator.
    serializers: {
      err: (value: unknown) => value,
    },
    // Cross-reference logs with traces. `trace.getActiveSpan()` is always safe
    // to call: with no OTel SDK started it returns undefined through the no-op
    // API, so this is inert when OTEL_EXPORTER_OTLP_ENDPOINT is unset (same
    // reasoning as CorrelationIdMiddleware's span attribute).
    mixin() {
      const span = trace.getActiveSpan();
      if (!span) return {};
      const { traceId, spanId } = span.spanContext();
      return { traceId, spanId };
    },
    ...(pretty
      ? {
          transport: {
            target: 'pino-pretty',
            options: {
              colorize: true,
              translateTime: 'SYS:standard',
              ignore: 'pid,hostname,service,env',
              messageFormat: '[{context}] {msg}',
            },
          },
        }
      : {}),
  };

  return destination ? pino(pinoOptions, destination) : pino(pinoOptions);
}

/**
 * Reads the factory options straight off `process.env`.
 *
 * Reading process.env here rather than ConfigService is deliberate and follows
 * the precedent documented at length in config.schema.ts and auth.module.ts:
 * the logger has to exist before `NestFactory.create()` returns (that is the
 * whole point — otherwise the bootstrap and module-init logs are emitted by
 * Nest's default text logger and lost to the aggregator), and ConfigModule's
 * `validate()` has not run at that moment. APP_ENV and LOG_LEVEL are still
 * declared and validated in config.schema.ts, so they remain part of the
 * documented config surface rather than undeclared reads.
 */
export function loggerOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): LoggerFactoryOptions {
  return {
    appEnv: (env.APP_ENV as AppEnv) || 'development',
    logLevel: env.LOG_LEVEL || 'info',
    logPretty: env.LOG_PRETTY,
    version: env.BUILD_VERSION,
    commit: env.BUILD_COMMIT,
  };
}
