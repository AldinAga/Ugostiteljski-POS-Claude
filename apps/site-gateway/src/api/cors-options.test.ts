import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { afterEach, describe, expect, it } from 'vitest';
import { gatewayCorsOptions } from './cors-options.js';

const ALLOWED = 'http://localhost:3000';

async function build(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(cors, gatewayCorsOptions([ALLOWED]));
  app.put('/thing', async () => ({ ok: true }));
  await app.ready();
  return app;
}

describe('gateway CORS options', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app.close();
  });

  it('answers a preflight from an allowed origin with every method the web apps use', async () => {
    app = await build();
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/thing',
      headers: { origin: ALLOWED, 'access-control-request-method': 'DELETE' },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(ALLOWED);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    const methods = String(res.headers['access-control-allow-methods']).split(',');
    for (const m of ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE']) {
      expect(methods).toContain(m);
    }
  });

  it('does not grant an origin that is not on the list', async () => {
    app = await build();
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/thing',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'PUT' },
    });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('marks a real cross-origin response with the allowed origin and credentials', async () => {
    app = await build();
    const res = await app.inject({ method: 'PUT', url: '/thing', headers: { origin: ALLOWED } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(ALLOWED);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });
});
