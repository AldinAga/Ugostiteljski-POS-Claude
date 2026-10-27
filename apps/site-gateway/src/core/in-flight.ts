/**
 * Work that is still running and may still write to SQLite: request handlers and worker ticks.
 *
 * The shutdown (core/shutdown.ts) closes the database only once this set is empty. Destroying a
 * till's socket does not stop its handler: a fiscal call that the PFR answers after the socket is
 * gone still has to record the signed invoice, and it can only do that while the database is
 * open. Closing the handle under it would leave `fiscal_documents` saying "never answered" for an
 * invoice the tax authority holds.
 *
 * Names are route patterns and worker names only, never a URL, a body or a credential: they end
 * up in the shutdown log when the deadline is hit with work pending.
 */

import type { FastifyInstance } from 'fastify';

export class InFlightWork {
  private readonly running = new Map<Promise<unknown>, string>();

  /** Registers the promise and returns it unchanged, so a call site can wrap in place. */
  track<T>(name: string, work: Promise<T>): Promise<T> {
    this.running.set(work, name);
    const settle = () => {
      this.running.delete(work);
    };
    work.then(settle, settle);
    return work;
  }

  /** What is still running, by name (with a count when one name runs more than once). */
  pending(): string[] {
    const counts = new Map<string, number>();
    for (const name of this.running.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
    return [...counts].map(([name, n]) => (n > 1 ? `${name} x${n}` : name));
  }

  /** Resolves once nothing is running, including work that starts while it waits. */
  async settled(): Promise<void> {
    while (this.running.size > 0) {
      await Promise.allSettled([...this.running.keys()]);
    }
  }
}

/** The process-wide tracker: main.ts's shutdown waits on it, the workers and routes feed it. */
export const inFlightWork = new InFlightWork();

/**
 * Tracks every route handler registered after this call (root and child scopes). Async handlers
 * return their promise; a handler that answers through `reply.send` alone returns nothing and is
 * not tracked, which is why the gateway's routes that write after a network call are async.
 */
export function trackRouteHandlers(gateway: FastifyInstance, work: InFlightWork = inFlightWork) {
  gateway.addHook('onRoute', (routeOptions) => {
    const handler = routeOptions.handler;
    const name = `${[routeOptions.method].flat().join(',')} ${routeOptions.url}`;
    routeOptions.handler = function trackedHandler(this: unknown, request, reply) {
      const result = (handler as (...args: unknown[]) => unknown).call(this, request, reply);
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        work.track(name, result as Promise<unknown>);
      }
      return result as never;
    };
  });
}
