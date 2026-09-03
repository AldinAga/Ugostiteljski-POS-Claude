import { EventEmitter } from 'node:events';
import { crashIngestBodyLimit } from './crash-ingest-body-limit.middleware';

function fakeRequest(method = 'POST') {
  const req = new EventEmitter() as any;
  req.method = method;
  req.headers = {};
  req.resume = jest.fn();
  return req;
}

function fakeResponse() {
  const res: any = {};
  res.statusCode = undefined;
  res.body = undefined;
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((body: unknown) => {
    res.body = body;
    return res;
  });
  return res;
}

describe('crashIngestBodyLimit', () => {
  it('passes a small valid JSON body through and parses it onto req.body', (done) => {
    const req = fakeRequest();
    const res = fakeResponse();
    const next = jest.fn(() => {
      expect(req.body).toEqual({ hello: 'world' });
      expect(res.status).not.toHaveBeenCalled();
      done();
    });

    crashIngestBodyLimit(64 * 1024)(req, res, next);
    req.emit('data', Buffer.from(JSON.stringify({ hello: 'world' })));
    req.emit('end');
  });

  it('rejects with 413 via Content-Length alone, without reading the body', () => {
    const req = fakeRequest();
    req.headers['content-length'] = String(70 * 1024);
    const res = fakeResponse();
    const next = jest.fn();

    crashIngestBodyLimit(64 * 1024)(req, res, next);

    expect(res.status).toHaveBeenCalledWith(413);
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects with 413 when streamed bytes exceed the limit even with no Content-Length header', () => {
    const req = fakeRequest();
    const res = fakeResponse();
    const next = jest.fn();

    crashIngestBodyLimit(1024)(req, res, next);
    // Two chunks that individually look fine but sum past the 1 KB limit.
    req.emit('data', Buffer.alloc(600, 'a'));
    req.emit('data', Buffer.alloc(600, 'b'));

    expect(res.status).toHaveBeenCalledWith(413);
    expect(next).not.toHaveBeenCalled();
    expect(req.resume).toHaveBeenCalled(); // drains the rest of the socket
  });

  it('rejects with 413 on multibyte UTF-8 input whose byte length exceeds the limit even though its JS string length does not', () => {
    // Each Cyrillic character below is 1 UTF-16 code unit (JS string.length
    // counts it as 1) but 2 bytes on the wire in UTF-8 — a limit enforced by
    // decoded character count (or naive `.length` on a JS string) would
    // wrongly ADMIT a payload that is actually oversized in bytes. This is
    // exactly PLAN.md's 64KB-not-16KB reasoning, exercised at a small scale.
    const limitBytes = 1000;
    // 600 Cyrillic chars = 600 JS string.length, but 1200 UTF-8 bytes.
    const cyrillic = 'Ð'.repeat(600);
    const payload = JSON.stringify({ message: cyrillic });
    const buf = Buffer.from(payload, 'utf8');

    expect(payload.length).toBeLessThan(limitBytes); // char count looks fine...
    expect(buf.length).toBeGreaterThan(limitBytes); // ...but byte count does not

    const req = fakeRequest();
    const res = fakeResponse();
    const next = jest.fn();

    crashIngestBodyLimit(limitBytes)(req, res, next);
    req.emit('data', buf);

    expect(res.status).toHaveBeenCalledWith(413);
    expect(next).not.toHaveBeenCalled();
  });

  it('responds 400 for a body that parses as invalid JSON', (done) => {
    const req = fakeRequest();
    const res = fakeResponse();
    const next = jest.fn();

    crashIngestBodyLimit(64 * 1024)(req, res, next);
    req.emit('data', Buffer.from('{not valid json'));
    req.emit('end');

    setImmediate(() => {
      expect(res.status).toHaveBeenCalledWith(400);
      expect(next).not.toHaveBeenCalled();
      done();
    });
  });

  it('passes non-POST requests straight through without consuming the body', () => {
    const req = fakeRequest('GET');
    const res = fakeResponse();
    const next = jest.fn();

    crashIngestBodyLimit(64 * 1024)(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });
});
