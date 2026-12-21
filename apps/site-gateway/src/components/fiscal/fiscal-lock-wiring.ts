import type { FastifyInstance } from 'fastify';
import type { FiscalLockState } from './fiscalization.service.js';

/**
 * The two places main.ts connects the hard lock to fiscalization, as functions so a test can run
 * the real wiring instead of rebuilding it: main.ts calls exactly these, and a wiring test fails
 * when it stops doing so.
 */

interface LockManagerLike {
  hardLockMiddleware(request: any, reply: any): Promise<void>;
  getHardLockState(): Promise<FiscalLockState>;
}

/**
 * Every non-exempt request passes the hard lock before its route runs, so a locked gateway answers
 * 423 to POST /fiscal/invoices (and refund, copy, profiles) with nothing written.
 */
export function registerHardLockHook(gateway: FastifyInstance, manager: LockManagerLike): void {
  gateway.addHook('onRequest', async (request, reply) => {
    await manager.hardLockMiddleware(request, reply);
    if (reply.sent) return;
  });
}

/** What the fiscal worker reads to log and report that it is draining under a lock. */
export function fiscalLockState(manager: LockManagerLike): () => Promise<FiscalLockState> {
  return () => manager.getHardLockState();
}
