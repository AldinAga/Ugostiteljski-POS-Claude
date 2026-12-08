import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Logger } from '../core/logger.js';
import { writeEnvAtomic } from '../installer/configure.js';
import { pruneOldBackups, rollbackTo, type InstallLayout } from './update-installer.js';

/**
 * The update restarts the process by exiting (the service recovery actions bring it back), so
 * whether the new version really came up can only be judged by the NEW process. This marker is
 * what crosses that restart: written before `current` moves, deleted only after the new version
 * answered /health/ready or after `current` was put back.
 */
export interface PendingUpdate {
  from: string;
  to: string;
  bootCount: number;
  /** Epoch ms after which a gateway that is still not ready counts as failed. */
  deadline: number;
}

/** Boots the new version gets, including crashes before it ever listens, before rolling back. */
const MAX_BOOTS = 3;

const markerPath = (layout: InstallLayout) =>
  path.join(layout.installsRoot, 'data', 'update-pending.json');

export async function readPendingUpdate(layout: InstallLayout): Promise<PendingUpdate | null> {
  let text: string;
  try {
    text = await fs.readFile(markerPath(layout), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const m = JSON.parse(text) as Partial<PendingUpdate>;
  if (
    typeof m.from !== 'string' ||
    typeof m.to !== 'string' ||
    typeof m.bootCount !== 'number' ||
    typeof m.deadline !== 'number'
  ) {
    throw new Error('update-pending.json is malformed');
  }
  return m as PendingUpdate;
}

export async function writePendingUpdate(layout: InstallLayout, marker: PendingUpdate): Promise<void> {
  await fs.mkdir(path.dirname(markerPath(layout)), { recursive: true });
  // Same temp + rename as .env: a torn marker would read as "no update pending" at the worst time.
  await writeEnvAtomic(markerPath(layout), JSON.stringify(marker));
}

export const clearPendingUpdate = (layout: InstallLayout) =>
  fs.rm(markerPath(layout), { force: true });

/**
 * Puts `current` back on `from`. The marker is dropped BEFORE asking for the restart, and also when
 * the rollback itself fails, so a failed rollback cannot turn into an endless restart loop: the
 * gateway stays up on the new version and the reason is in the log. Returns whether a restart was
 * requested.
 */
export async function rollBack(
  layout: InstallLayout,
  marker: PendingUpdate,
  reason: string,
  opts: { logger: Logger; restart: () => void }
): Promise<boolean> {
  const { logger, restart } = opts;
  try {
    await rollbackTo(layout, marker.from);
  } catch (err) {
    logger.error(
      { err, from: marker.from, to: marker.to, reason },
      'Update nije uspeo, a vraćanje na prethodnu verziju takođe nije; ostaje nova verzija'
    );
    await clearPendingUpdate(layout);
    return false;
  }
  await clearPendingUpdate(layout);
  logger.error(
    { from: marker.from, to: marker.to, reason },
    'Update nije uspeo; vraćena je prethodna verzija'
  );
  restart();
  return true;
}

/**
 * First thing at boot, before anything can crash: counts this boot in the marker. Returns the
 * marker while the new version still has boots left, null when there is nothing to verify (or when
 * it just rolled back and asked for a restart; the caller must stop starting up).
 */
export async function beginPendingBoot(
  layout: InstallLayout,
  opts: { logger: Logger; restart: () => void }
): Promise<PendingUpdate | null> {
  let marker: PendingUpdate | null;
  try {
    marker = await readPendingUpdate(layout);
  } catch (err) {
    opts.logger.error({ err }, 'update-pending.json se ne može pročitati; briše se');
    await clearPendingUpdate(layout);
    return null;
  }
  if (!marker) return null;

  marker = { ...marker, bootCount: marker.bootCount + 1 };
  if (marker.bootCount > MAX_BOOTS) {
    await rollBack(layout, marker, `nova verzija se nije podigla u ${MAX_BOOTS} pokušaja`, opts);
    return null;
  }
  await writePendingUpdate(layout, marker);
  return marker;
}

/** The real readiness probe, over loopback on the port the gateway listens on. */
export async function checkLocalReady(port: number, fetchFn: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchFn(`http://127.0.0.1:${port}/health/ready`, {
      signal: AbortSignal.timeout(10000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * After the server listens: waits for the real /health/ready until the marker's deadline. Ready
 * records the new version and prunes; anything else rolls back.
 */
export async function finishPendingBoot(
  layout: InstallLayout,
  marker: PendingUpdate,
  opts: {
    logger: Logger;
    checkReady: () => Promise<boolean>;
    restart: () => void;
    keepBackups?: number;
    sleep?: (ms: number) => Promise<void>;
  }
): Promise<void> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let ready = await opts.checkReady();
  while (!ready && Date.now() < marker.deadline) {
    await sleep(1000);
    ready = await opts.checkReady();
  }
  if (!ready) {
    await rollBack(layout, marker, 'provera spremnosti nije prošla do isteka roka', opts);
    return;
  }

  // Without this the worker would offer the same version again at the next interval.
  const envPath = path.join(layout.installsRoot, '.env');
  try {
    const text = await fs.readFile(envPath, 'utf8');
    const line = `UPDATE_CURRENT_VERSION=${marker.to}`;
    const next = /^UPDATE_CURRENT_VERSION=.*$/m.test(text)
      ? text.replace(/^UPDATE_CURRENT_VERSION=.*$/m, line)
      : `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${line}\n`;
    await writeEnvAtomic(envPath, next);
  } catch (err) {
    opts.logger.error({ err, version: marker.to }, 'Nova verzija radi, ali .env nije ažuriran');
  }
  await clearPendingUpdate(layout);
  await pruneOldBackups(layout, opts.keepBackups ?? 5);
  opts.logger.info({ from: marker.from, to: marker.to }, 'Update je uspeo');
}
