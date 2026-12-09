import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Logger } from '../core/logger.js';
import { writeEnvAtomic } from '../installer/configure.js';
import {
  getCurrentVersion,
  isSafeVersion,
  pruneOldBackups,
  rollbackTo,
  type InstallLayout,
} from './update-installer.js';

/**
 * The update restarts the process by exiting (the service recovery actions bring it back), so
 * whether the new version really came up can only be judged by the NEW process. This marker is
 * what crosses that restart: written before `current` moves, deleted only after the new version
 * answered /health/ready or after `current` was put back.
 */
export interface PendingUpdate {
  from: string;
  to: string;
  /** Boots that did not reach a listening server (a boot that listens is given back, see finishPendingBoot). */
  bootCount: number;
  /** Epoch ms after which a gateway that is still not ready counts as failed. */
  deadline: number;
  /** Set at the first boot of the new version; the deadline is measured from there, not from the copy. */
  firstBootAt?: number;
}

/** Boots the new version gets, including crashes before it ever listens, before rolling back. */
const MAX_BOOTS = 3;
/** Same window update-manager.service.ts gives the marker; duplicated because that file is not ours to import from here. */
const READY_WINDOW_MS = 5 * 60 * 1000;
const TRANSIENT_READ_ERRORS = new Set(['EBUSY', 'EACCES', 'EPERM']);

const markerPath = (layout: InstallLayout) =>
  path.join(layout.installsRoot, 'data', 'update-pending.json');

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The marker is there but its content cannot be trusted (as opposed to: cannot be read right now). */
export class CorruptMarkerError extends Error {}

export async function readPendingUpdate(
  layout: InstallLayout,
  opts: { sleep?: (ms: number) => Promise<void>; attempts?: number } = {}
): Promise<PendingUpdate | null> {
  const sleep = opts.sleep ?? realSleep;
  const attempts = opts.attempts ?? 5;
  let text: string | undefined;
  for (let i = 1; text === undefined; i++) {
    try {
      text = await fs.readFile(markerPath(layout), 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      // An antivirus scan or backup agent holding the file for a moment is not corruption.
      if (!TRANSIENT_READ_ERRORS.has(code ?? '') || i >= attempts) throw err;
      await sleep(200);
    }
  }
  let m: Partial<PendingUpdate>;
  try {
    m = JSON.parse(text) as Partial<PendingUpdate>;
  } catch {
    throw new CorruptMarkerError('update-pending.json is not valid JSON');
  }
  if (
    !m ||
    !isSafeVersion(m.from) ||
    !isSafeVersion(m.to) ||
    typeof m.bootCount !== 'number' ||
    typeof m.deadline !== 'number' ||
    (m.firstBootAt !== undefined && typeof m.firstBootAt !== 'number')
  ) {
    throw new CorruptMarkerError('update-pending.json is malformed');
  }
  return m as PendingUpdate;
}

export async function writePendingUpdate(
  layout: InstallLayout,
  marker: PendingUpdate
): Promise<void> {
  await fs.mkdir(path.dirname(markerPath(layout)), { recursive: true });
  // Same temp + rename as .env: a torn marker would read as "no update pending" at the worst time.
  await writeEnvAtomic(markerPath(layout), JSON.stringify(marker));
}

export const clearPendingUpdate = (layout: InstallLayout) =>
  fs.rm(markerPath(layout), { force: true });

/**
 * Puts `current` back on `from` (or the next newest complete version when `from` is damaged). The
 * marker is dropped BEFORE asking for the restart, and also when the rollback itself fails, so a
 * failed rollback cannot turn into an endless restart loop: the gateway stays up on the new version
 * and the reason is in the log. `keepMarkerOnFailure` is for callers that crash right after
 * (guarded-start): the marker stays so the next boot can try again, and the boot count it already
 * carries is what ends that. Returns whether a restart was requested.
 */
export async function rollBack(
  layout: InstallLayout,
  marker: PendingUpdate,
  reason: string,
  opts: { logger: Logger; restart: () => void; keepMarkerOnFailure?: boolean }
): Promise<boolean> {
  const { logger, restart } = opts;
  const clear = () =>
    clearPendingUpdate(layout).catch((err) =>
      logger.error({ err }, 'update-pending.json se ne može obrisati')
    );
  let target: string;
  try {
    target = await rollbackTo(layout, marker.from, { fallbackExcluding: [marker.to] });
  } catch (err) {
    if (opts.keepMarkerOnFailure) {
      logger.error(
        { err, from: marker.from, to: marker.to, reason },
        'Update nije uspeo, a vraćanje na prethodnu verziju takođe nije; marker ostaje, sledeći start pokušava ponovo (najviše do isteka broja pokušaja)'
      );
      return false;
    }
    logger.error(
      { err, from: marker.from, to: marker.to, reason },
      'Update nije uspeo, a vraćanje na prethodnu verziju takođe nije; ostaje nova verzija'
    );
    await clear();
    return false;
  }
  await clear();
  logger.error(
    { from: marker.from, to: marker.to, restoredTo: target, reason },
    'Update nije uspeo; vraćena je prethodna verzija'
  );
  restart();
  return true;
}

/**
 * The marker cannot be trusted, so `from` is unknown. The new version is whatever `current` points
 * at; go back to the newest complete version that is not that one.
 */
async function recoverFromCorruptMarker(
  layout: InstallLayout,
  err: unknown,
  opts: { logger: Logger; restart: () => void }
): Promise<null> {
  const { logger } = opts;
  logger.error(
    { err },
    'update-pending.json je oštećen; pokušava se vraćanje na prethodnu verziju'
  );
  try {
    const current = await getCurrentVersion(layout).catch(() => null);
    // rollbackTo with a name that cannot exist makes it choose the newest complete version itself.
    const target = await rollbackTo(layout, 'none', {
      fallbackExcluding: current ? [current] : [],
    }).catch((e) => {
      logger.error({ err: e }, 'Nema verzije na koju se može vratiti');
      return null;
    });
    await clearPendingUpdate(layout);
    if (target) {
      logger.error({ from: current, restoredTo: target }, 'Vraćena je prethodna verzija');
      opts.restart();
    }
  } catch (e) {
    logger.error({ err: e }, 'Vraćanje zbog oštećenog update-pending.json nije uspelo');
  }
  return null;
}

/**
 * First thing at boot, before anything can crash: counts this boot in the marker. Returns the
 * marker while the new version still has boots left, null when there is nothing to verify (or when
 * it just rolled back and asked for a restart; the caller must stop starting up).
 */
export async function beginPendingBoot(
  layout: InstallLayout,
  opts: { logger: Logger; restart: () => void; sleep?: (ms: number) => Promise<void> }
): Promise<PendingUpdate | null> {
  let marker: PendingUpdate | null;
  try {
    marker = await readPendingUpdate(layout, { sleep: opts.sleep });
  } catch (err) {
    if (err instanceof CorruptMarkerError) return recoverFromCorruptMarker(layout, err, opts);
    // Locked or unreadable for another reason: deleting or rolling back on a guess could undo a
    // good update, so the marker stays and this boot is simply not counted.
    opts.logger.error(
      { err },
      'update-pending.json se ne može pročitati; ostaje, boot se ne broji'
    );
    return null;
  }
  if (!marker) return null;

  let next: PendingUpdate = { ...marker, bootCount: marker.bootCount + 1 };
  if (next.bootCount > MAX_BOOTS) {
    await rollBack(layout, next, `nova verzija se nije podigla u ${MAX_BOOTS} pokušaja`, opts);
    return null;
  }
  if (next.firstBootAt === undefined) {
    // The deadline was set before the bundle was copied and the service restarted; time spent
    // there must not eat the window the new version has to become ready.
    const now = Date.now();
    next = { ...next, firstBootAt: now, deadline: Math.max(next.deadline, now + READY_WINDOW_MS) };
  }
  try {
    await writePendingUpdate(layout, next);
  } catch (err) {
    // A boot that cannot be counted could repeat forever; treat it as the last one.
    opts.logger.error({ err }, 'Brojanje boota se ne može upisati; update se vraća');
    await rollBack(layout, next, 'brojanje pokušaja se ne može upisati', opts);
    return null;
  }
  return next;
}

/** `0.0.0.0`, `::` and an empty host mean "all interfaces", which loopback reaches; a specific bind address does not. */
export function readinessHost(host: string | undefined): string {
  const h = (host ?? '').trim();
  if (h === '' || h === '0.0.0.0' || h === '::' || h === '[::]') return '127.0.0.1';
  return h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
}

/** The real readiness probe, on the address the gateway listens on (loopback when it listens on all of them). */
export async function checkLocalReady(
  port: number,
  fetchFn: typeof fetch = fetch,
  host?: string
): Promise<boolean> {
  try {
    const res = await fetchFn(`http://${readinessHost(host)}:${port}/health/ready`, {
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
  const sleep = opts.sleep ?? realSleep;
  // This boot reached a listening server, so it does not count against MAX_BOOTS: a manual restart
  // or a reboot of a healthy gateway must not use up the new version's attempts. The deadline still
  // bounds a version that listens and then dies.
  try {
    await writePendingUpdate(layout, { ...marker, bootCount: Math.max(0, marker.bootCount - 1) });
  } catch (err) {
    opts.logger.warn({ err }, 'Boot nije mogao da se označi kao uspešan');
  }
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
    // A function, so `$&` or `$1` in a version name is not read as a replacement pattern.
    const next = /^UPDATE_CURRENT_VERSION=.*$/m.test(text)
      ? text.replace(/^UPDATE_CURRENT_VERSION=.*$/m, () => line)
      : `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${line}\n`;
    await writeEnvAtomic(envPath, next);
  } catch (err) {
    opts.logger.error({ err, version: marker.to }, 'Nova verzija radi, ali .env nije ažuriran');
  }
  await clearPendingUpdate(layout);
  await pruneOldBackups(layout, opts.keepBackups ?? 5);
  opts.logger.info({ from: marker.from, to: marker.to }, 'Update je uspeo');
}
