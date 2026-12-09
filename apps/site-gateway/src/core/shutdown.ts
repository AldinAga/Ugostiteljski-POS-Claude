/**
 * The gateway's shutdown, which MUST end.
 *
 * It runs on SIGTERM/SIGINT and, more importantly, on the self-restart after the owner links the
 * gateway to the cloud: the process exits and its supervisor (Docker's restart policy, the
 * Windows service) starts it again with the new identity. A shutdown that never finishes is
 * therefore not a slow restart but a dead gateway: port open, nothing answering, the cloud
 * waiting forever for the heartbeat of a box that is "Povezan" and never "Na mreži".
 *
 * `gateway.close()` alone has no upper bound. It waits for every connection to end, and on a
 * shop LAN some never end by themselves: a socket stuck in the middle of a request (Node stops
 * enforcing headersTimeout/requestTimeout once close() starts), a WebSocket peer that never
 * answers the close frame (a kitchen tablet that went to sleep), a proxied call the cloud has
 * not answered. So:
 *   1. close() is given a short grace to finish politely (WebSockets get their close frame from
 *      the plugins' own close hooks, idle keep-alives are reaped by Node);
 *   2. then every connection still open is destroyed, and any that arrives later is destroyed on
 *      arrival (the proxy keeps the listener open until its own WebSocket clients are gone);
 *   3. the database is closed only once the request handlers and worker ticks still running have
 *      settled (core/in-flight.ts): a destroyed socket does not stop a handler that is waiting on
 *      the PFR or the cloud and will then record the answer;
 *   4. a hard deadline over the whole sequence logs the step and the work still pending and exits
 *      with the intended code anyway, leaving the database unclosed rather than closing it under
 *      a pending write.
 * Every step's failure is logged and the sequence continues: a worker that throws on stop must
 * not keep the database open or the process alive.
 */

import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { Logger } from './logger.js';
import { inFlightWork, type InFlightWork } from './in-flight.js';

export interface ShutdownStep {
  name: string;
  run: () => void | Promise<void>;
}

export interface ConnectionTracker {
  /** Destroys every open connection, and from now on every new one as it arrives. */
  destroyAll(): number;
}

/**
 * Remembers every TCP connection of the server, including upgraded WebSockets, which Node's own
 * closeAllConnections() no longer counts as HTTP connections once the upgrade completed.
 */
export function trackConnections(server: Server): ConnectionTracker {
  const sockets = new Set<Socket>();
  let destroying = false;
  server.on('connection', (socket: Socket) => {
    if (destroying) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return {
    destroyAll() {
      destroying = true;
      const count = sockets.size;
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      return count;
    },
  };
}

export interface ShutdownOptions {
  logger: Logger;
  gateway: FastifyInstance;
  connections: ConnectionTracker;
  /**
   * Request handlers and worker ticks still running. The database closes only once they settled;
   * defaults to the process-wide tracker that createGateway and the workers feed.
   */
  work?: InFlightWork;
  /** Worker stops, run before the server closes. */
  stops: ShutdownStep[];
  /** Run after the server closed (the database). */
  after: ShutdownStep[];
  /** process.exit in production; injected so tests never end the test runner. */
  exit: (code: number) => void;
  /** The whole sequence, after which the process exits regardless. */
  deadlineMs?: number;
  /** How long close() may finish politely before the open connections are destroyed. */
  graceMs?: number;
}

/**
 * Exit code of the self-restart after linking. Under WinSW a child that exits 0 is reported to
 * Windows as a clean stop, so the service's recovery actions never fire and the gateway stays
 * down. 75 (EX_TEMPFAIL) reads as a failure there; Docker's restart policy restarts on any code.
 */
export const RESTART_EXIT_CODE = 75;

/** The one way main.ts asks for the post-link restart, so a test can pin the exit code it asks for. */
export function requestCloudLinkRestart(
  shutdown: (signal: string, code?: number) => unknown
): void {
  void shutdown('cloud-link', RESTART_EXIT_CODE);
}

const DEFAULT_DEADLINE_MS = 10_000;
const DEFAULT_GRACE_MS = 2_000;

export function createShutdown(options: ShutdownOptions) {
  const { logger, gateway, connections, stops, after, exit } = options;
  const work = options.work ?? inFlightWork;
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const graceMs = Math.min(options.graceMs ?? DEFAULT_GRACE_MS, deadlineMs / 2);
  let running: Promise<void> | null = null;
  let exited = false;

  const exitOnce = (code: number) => {
    if (exited) return;
    exited = true;
    exit(code);
  };

  const sequence = async (signal: string, code: number): Promise<void> => {
    let pendingStep = 'start';
    const deadline = setTimeout(() => {
      logger.error(
        // Route patterns and worker names only (see core/in-flight.ts), never a URL or a body.
        { signal, pendingStep, pendingWork: work.pending(), deadlineMs },
        'Shutdown did not finish in time; exiting anyway'
      );
      exitOnce(code);
    }, deadlineMs);

    const runStep = async (step: ShutdownStep) => {
      pendingStep = step.name;
      try {
        await step.run();
      } catch (err) {
        logger.error({ err, step: step.name }, 'Shutdown step failed; continuing');
      }
    };

    logger.info({ signal }, 'Shutting down');
    for (const step of stops) await runStep(step);

    await runStep({
      name: 'gateway.close',
      run: async () => {
        const closed = gateway.close();
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        const politely = await Promise.race([
          closed.then(() => true),
          new Promise<boolean>((resolve) => {
            graceTimer = setTimeout(() => resolve(false), graceMs);
          }),
        ]);
        clearTimeout(graceTimer);
        if (!politely) {
          const destroyed = connections.destroyAll();
          logger.warn(
            { destroyed, graceMs },
            'Connections still open after the grace period were closed by force'
          );
          await closed;
        }
      },
    });

    // A destroyed socket does not stop its handler, and stop() does not stop a tick already
    // running: both may still be waiting on the network and then write. The database stays open
    // until they settle. If the deadline comes first the process exits WITHOUT closing it, which
    // is safe for SQLite (every statement is already committed); a write against a closed handle
    // is the failure this avoids.
    await runStep({ name: 'in-flight work', run: () => work.settled() });
    if (exited) return;

    for (const step of after) await runStep(step);
    clearTimeout(deadline);
    if (exited) return;
    logger.info('Shutdown complete');
    exitOnce(code);
  };

  /** Idempotent: a SIGTERM during the cloud-link restart joins the shutdown already running. */
  return (signal: string, code = 0): Promise<void> => {
    running ??= sequence(signal, code);
    return running;
  };
}
