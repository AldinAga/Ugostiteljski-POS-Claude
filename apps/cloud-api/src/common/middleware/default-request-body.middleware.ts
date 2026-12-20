import type { NextFunction, Request, Response } from 'express';

/**
 * Express 4 gave every request a `req.body` of `{}` when it carried none; Express 5 (Nest 11) leaves
 * it undefined. Handlers whose body is an inline type are not checked by ValidationPipe and read it
 * directly, so a bodyless request became a TypeError and a 500 instead of the usual 400.
 *
 * Runs as module middleware, after Nest has mounted the json/urlencoded parsers, so it only fills a
 * gap and never replaces a parsed body. It does not touch `req.rawBody`, and the crash-ingest route
 * (which parses its own body ahead of the parsers) already sets `req.body`.
 */
export function defaultRequestBody(req: Request, _res: Response, next: NextFunction): void {
  if (req.body === undefined) req.body = {};
  next();
}
