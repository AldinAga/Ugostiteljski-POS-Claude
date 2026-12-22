import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/index.js';
import { createGateway } from '../core/gateway.js';
import { HardLockManager, installHardLock } from './hard-lock.js';

/**
 * An allowlisted request that gets through a lock leaves one audit line; a pass while unlocked and
 * a refusal leave none. Real hard lock on a real Fastify gateway (installHardLock), as hard-lock.test.ts.
 */
const SECRET_BODY = { token: 'sekret-token-123', assertion: 'employee-assertion-xyz' };

interface Recorded {
  info: Array<{ obj: any; msg: string }>;
  warn: Array<{ obj: any; msg: string }>;
}

async function gateway(opts: { locked: boolean; infoThrows?: boolean }) {
  const rec: Recorded = { info: [], warn: [] };
  const logger = {
    info: (obj: any, msg: string) => {
      if (opts.infoThrows) throw new Error('log sink down');
      rec.info.push({ obj, msg });
    },
    warn: (obj: any, msg: string) => void rec.warn.push({ obj, msg }),
    error: () => {},
    debug: () => {},
  } as any;
  const lock = new HardLockManager({} as Config, {} as any, logger);
  vi.spyOn(lock, 'getHardLockState').mockResolvedValue({
    isLocked: opts.locked,
    reason: 'zaključano',
    reasonCode: opts.locked ? 'ENTITLEMENT_EXPIRED' : 'OK',
    allowlistedActions: [],
  });
  const app: FastifyInstance = createGateway({} as Config, logger);
  app.addHook('onRequest', async (request) => {
    (request as any).device = { id: 'dev-7' };
  });
  installHardLock(app, lock);
  app.post('/orders/:id/payments', async () => ({ ok: true }));
  app.post('/orders', async () => ({ ok: true }));
  await app.ready();
  return { app, rec };
}

const passes = (rec: Recorded) =>
  rec.info.filter((e) => e.obj?.audit === 'hard_lock_allowlist_pass');

describe('hard lock: allowlist pass audit', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    vi.restoreAllMocks();
  });

  it('records one entry for an allowlisted pass under lock, with no query string or secrets', async () => {
    const g = await gateway({ locked: true });
    app = g.app;
    const res = await app.inject({
      method: 'POST',
      url: '/orders/o-1/payments?token=sekret-query&x=1',
      headers: {
        authorization: 'Bearer sekret-header',
        'x-employee-assertion': 'sekret-assertion',
      },
      payload: SECRET_BODY,
    });
    expect(res.statusCode).toBe(200);
    const entries = passes(g.rec);
    expect(entries).toHaveLength(1);
    const e = entries[0]!.obj;
    expect(e).toMatchObject({
      action: 'close_order',
      method: 'POST',
      path: '/orders/o-1/payments',
      reasonCode: 'ENTITLEMENT_EXPIRED',
      locked: true,
      deviceId: 'dev-7',
    });
    expect(Number.isNaN(Date.parse(e.at))).toBe(false);
    const dump = JSON.stringify(entries);
    for (const secret of ['sekret', 'employee-assertion', 'token=', '?']) {
      expect(dump).not.toContain(secret);
    }
  });

  it('records nothing while the gateway is unlocked', async () => {
    const g = await gateway({ locked: false });
    app = g.app;
    const res = await app.inject({ method: 'POST', url: '/orders/o-1/payments' });
    expect(res.statusCode).toBe(200);
    expect(g.rec.info).toEqual([]);
  });

  it('a non-allowlisted route under lock is refused with 423 and leaves no pass entry', async () => {
    const g = await gateway({ locked: true });
    app = g.app;
    const res = await app.inject({ method: 'POST', url: '/orders' });
    expect(res.statusCode).toBe(423);
    expect(passes(g.rec)).toEqual([]);
  });

  it('an audit writer that throws does not block the request and warns once', async () => {
    const g = await gateway({ locked: true, infoThrows: true });
    app = g.app;
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({ method: 'POST', url: '/orders/o-1/payments' });
      expect(res.statusCode).toBe(200);
    }
    expect(g.rec.warn.filter((w) => /allowlist pass/.test(w.msg))).toHaveLength(1);
  });
});
