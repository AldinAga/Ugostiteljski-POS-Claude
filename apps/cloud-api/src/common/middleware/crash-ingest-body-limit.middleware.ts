/**
 * Pre-parse 64 KB body-size ceiling for POST /api/v1/telemetry/crash ONLY.
 *
 * PLAN.md B2/R2/R3: main.ts creates the app with `rawBody: true`, and Nest's
 * default body parser (registered internally, once, for every route —
 * see @nestjs/core's NestApplication#registerParserMiddleware, called from
 * inside `app.init()`/`app.listen()`) parses AND RETAINS the full body
 * before any guard, interceptor or `@Body()` DTO validation ever runs. A
 * `@MaxLength` on the DTO, or any other route-level/post-parse check, is
 * therefore too late — the oversized body has already been read into
 * memory by the time that code executes. This middleware exists to reject
 * it before a single byte beyond the limit is buffered.
 *
 * Why this actually runs BEFORE Nest's own parser (verified by reading
 * @nestjs/core/nest-application.js and @nestjs/platform-express's
 * ExpressAdapter): `app.use(path, fn)` on the object returned by
 * `NestFactory.create()` forwards immediately to the underlying Express
 * app's own `.use()`, registering the middleware in the Express stack in
 * call order — synchronously, at the point main.ts calls it. Nest's own
 * `registerParserMiddleware()` (which mounts the global `json()`/
 * `urlencoded()` parsers used by every other route) is NOT called until
 * `app.init()` runs, which is triggered by `app.listen()` — i.e. strictly
 * AFTER every `app.use()` call already made earlier in main.ts's
 * `bootstrap()`. Mounting this middleware with a literal path
 * (`/api/v1/telemetry/crash`, matching `app.setGlobalPrefix('api/v1')` +
 * this route's controller path — Nest's global prefix rewrites route
 * REGISTRATION, not the incoming request URL, so the literal wire path is
 * exactly this) before `app.listen()` in main.ts is therefore sufficient to
 * run ahead of Nest's default parser for this one path, without touching
 * `bodyParser`/`rawBody` behaviour for any other route — in particular the
 * signed-webhook route's existing `rawBody` arrangement is untouched.
 *
 * 64 KB, not 16 KB: docs/crash-reporting.md's own field caps (message 1000 +
 * stack 4000 + componentStack 2000 + userAgent 256 chars, ~7.3k chars total)
 * would 413 legitimate payloads at 16 KB once this Serbian-language
 * product's Cyrillic/Latin-extended text (2 bytes/char in UTF-8) and JSON
 * structural overhead are counted. 64 KB leaves real headroom without being
 * a useful DoS lever.
 *
 * Counts RAW BYTES actually received off the wire — not the `Content-Length`
 * header (an attacker can omit it or lie: chunked transfer-encoding has no
 * such header at all) and not decoded/JSON string length (which UNDERCOUNTS
 * multi-byte UTF-8 — a string of N Cyrillic characters is N JS `string.length`
 * but 2N bytes on the wire, exactly the gap a byte-based check must not have).
 */
import type { NextFunction, Request, Response } from 'express';

export const CRASH_INGEST_BODY_LIMIT_BYTES = 64 * 1024;

const TOO_LARGE_BODY = {
  statusCode: 413,
  error: 'Payload Too Large',
  message: 'Request body exceeds the size limit for this route',
};

const BAD_JSON_BODY = {
  statusCode: 400,
  error: 'Bad Request',
  message: 'Invalid JSON body',
};

export function crashIngestBodyLimit(limitBytes: number = CRASH_INGEST_BODY_LIMIT_BYTES) {
  return function crashIngestBodyLimitMiddleware(
    req: Request,
    res: Response,
    next: NextFunction
  ): void {
    // Only POST carries a body on this route; anything else (e.g. an OPTIONS
    // preflight the CORS middleware didn't already short-circuit) passes
    // through untouched.
    if (req.method !== 'POST') {
      next();
      return;
    }

    // Fast path: a well-formed Content-Length that already exceeds the
    // limit is rejected without reading any of the body off the socket.
    const contentLengthHeader = req.headers['content-length'];
    const contentLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
    if (Number.isFinite(contentLength) && contentLength > limitBytes) {
      res.status(413).json(TOO_LARGE_BODY);
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onError);
    };

    const reject = () => {
      if (settled) return;
      settled = true;
      cleanup();
      // Drain and discard whatever is left on the socket rather than
      // destroying the connection outright, so the client can still read
      // the 413 response instead of seeing a bare connection reset.
      req.resume();
      res.status(413).json(TOO_LARGE_BODY);
    };

    const onData = (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > limitBytes) {
        reject();
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();

      if (total === 0) {
        req.body = {};
        (req as unknown as { _body: boolean })._body = true;
        next();
        return;
      }

      const raw = Buffer.concat(chunks, total);
      try {
        req.body = JSON.parse(raw.toString('utf8'));
        (req as unknown as { _body: boolean })._body = true;
        next();
      } catch {
        res.status(400).json(BAD_JSON_BODY);
      }
    };

    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      // Client disconnected mid-body / socket error — nothing to respond to.
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onError);
  };
}
