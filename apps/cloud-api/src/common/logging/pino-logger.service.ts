import type { LoggerService, LogLevel } from '@nestjs/common';
import type pino from 'pino';
import { redactText } from './redaction';

/**
 * Adapts Nest's `LoggerService` onto a pino logger, so `new Logger('Foo')`
 * anywhere in cloud-api produces a structured JSON record instead of a
 * formatted text line.
 *
 * ─── The `logger.error(msg, contextObject)` defect ───────────────────────────
 *
 * Nest's contract is `error(message: any, stack?: string, context?: string)`.
 * The second positional argument is a STRING STACK TRACE. A call site that
 * passes an object there:
 *
 *     this.logger.error('Request failed', { correlationId, statusCode });
 *
 * gets that object coerced into the stack slot, where Nest's default
 * ConsolePrinter renders it as `[object Object]`. Two things are destroyed at
 * once: the field values (unqueryable, often unreadable) and the real error's
 * stack (never captured, because the slot was already occupied). That is the
 * lossy half of this defect, and it is invisible in dev because the line still
 * "looks fine".
 *
 * Fixing the call sites is necessary but not sufficient — the next person to
 * write one reintroduces it. So this adapter is also the structural fix:
 *
 *   • a `string` param that LOOKS like a stack (`\n  at …`) → `err.stack`
 *   • a `string` param that does not                        → treated as the
 *                                                             Nest `context`
 *   • an `Error` param                                      → `err` (type +
 *                                                             message + stack)
 *   • any other object                                      → MERGED as
 *                                                             structured
 *                                                             top-level fields
 *
 * so `logger.error('Request failed', { correlationId })` now yields
 * `{"level":"error","msg":"Request failed","correlationId":"…"}` rather than
 * a mangled stack. Nothing is silently dropped and nothing lands in the wrong
 * slot regardless of which of the two conventions a call site follows.
 *
 * ─── Message scrubbing ───────────────────────────────────────────────────────
 * pino's `formatters.log` hook (see logger.factory.ts) redacts the structured
 * object but never sees `msg`, so the message text is scrubbed here. This is
 * not theoretical: `msg` is where a hand-built string like
 * `KDS WS handshake rejected: token=eyJhbGciOi…` would otherwise carry a live
 * JWT straight into the aggregator.
 */
export class PinoLoggerService implements LoggerService {
  private levels: Set<LogLevel> | null = null;

  constructor(private readonly root: pino.Logger) {}

  /** The underlying pino logger, for callers that want to bind fields directly. */
  get pino(): pino.Logger {
    return this.root;
  }

  log(message: unknown, ...optionalParams: unknown[]): void {
    this.write('info', 'log', message, optionalParams);
  }

  error(message: unknown, ...optionalParams: unknown[]): void {
    this.write('error', 'error', message, optionalParams);
  }

  warn(message: unknown, ...optionalParams: unknown[]): void {
    this.write('warn', 'warn', message, optionalParams);
  }

  debug(message: unknown, ...optionalParams: unknown[]): void {
    this.write('debug', 'debug', message, optionalParams);
  }

  verbose(message: unknown, ...optionalParams: unknown[]): void {
    this.write('trace', 'verbose', message, optionalParams);
  }

  fatal(message: unknown, ...optionalParams: unknown[]): void {
    this.write('fatal', 'fatal', message, optionalParams);
  }

  /**
   * Nest calls this when `NestFactory.create({ logger: ['error', 'warn'] })`
   * style filtering is configured. Honoured as an additional filter on top of
   * pino's own level so both mechanisms behave as the caller expects.
   */
  setLogLevels(levels: LogLevel[]): void {
    this.levels = new Set(levels);
  }

  private write(
    pinoLevel: 'info' | 'error' | 'warn' | 'debug' | 'trace' | 'fatal',
    nestLevel: LogLevel,
    message: unknown,
    optionalParams: unknown[]
  ): void {
    if (this.levels && !this.levels.has(nestLevel)) return;

    const params = [...optionalParams];
    const fields: Record<string, unknown> = {};

    // Nest's `Logger` instance appends its own `context` string as the LAST
    // argument (see Logger#error in @nestjs/common), so peel that off first.
    const last = params[params.length - 1];
    if (typeof last === 'string' && !looksLikeStack(last)) {
      fields.context = params.pop() as string;
    }

    for (const param of params) {
      if (param === undefined || param === null) continue;

      if (param instanceof Error) {
        // Redaction of the Error's own properties happens in the pino
        // `formatters.log` hook, which walks Error instances specially.
        fields.err = param;
      } else if (typeof param === 'string') {
        // The Nest stack slot. Kept as `err.stack` so a record carrying only a
        // stack still lands under the same `err` key an Error would use.
        const err = (fields.err as Record<string, unknown>) ?? {};
        fields.err = { ...err, stack: param };
      } else if (typeof param === 'object') {
        Object.assign(fields, param as Record<string, unknown>);
      } else {
        // A number/boolean passed as an extra arg is meaningless in either
        // slot; keep it rather than drop it, but somewhere harmless.
        const details = (fields.details as unknown[]) ?? [];
        details.push(param);
        fields.details = details;
      }
    }

    let msg: string;
    if (message instanceof Error) {
      // `logger.error(err)` — a documented Nest usage. Do not lose the stack.
      fields.err ??= message;
      msg = message.message;
    } else if (typeof message === 'string') {
      msg = message;
    } else {
      fields.payload = message;
      msg = '';
    }

    this.root[pinoLevel](fields, redactText(msg));
  }
}

/**
 * A V8 stack trace is a message line followed by `    at …` frames. Any string
 * containing such a frame is a stack, not a Nest context label — context
 * labels are single-token class names (`OrderService`, `HTTP`).
 */
export function looksLikeStack(value: string): boolean {
  return /\n\s*at\s/.test(value);
}
