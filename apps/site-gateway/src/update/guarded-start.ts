import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Logger } from '../core/logger.js';
import {
  beginPendingBoot,
  readPendingUpdate,
  rollBack,
  type PendingUpdate,
} from './pending-update.js';
import { repairInstallLayout, type InstallLayout } from './update-installer.js';

/**
 * Runs before the application is imported, so a new version that cannot even load its modules
 * (missing dependency, syntax error) still gets counted and rolled back. This file and what it
 * imports (pending-update, update-installer, installer/configure, core/shutdown) must stay on
 * node built-ins only: anything heavier would fail the same way and take the rollback with it.
 */
/** installsRoot is the one boot resolved, so main does not resolve its own (config) and disagree. */
export type StartMain = (
  pending: PendingUpdate | null | undefined,
  installsRoot: string | null
) => Promise<void>;

/**
 * Where the update marker lives, without the config module. The installer writes
 * UPDATE_INSTALLS_ROOT into the .env next to the service's working directory; null when it is
 * set nowhere, and then main counts the boot itself (as before this guard existed).
 */
export async function resolveInstallsRoot(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): Promise<string | null> {
  if (env.UPDATE_INSTALLS_ROOT) return env.UPDATE_INSTALLS_ROOT;
  try {
    const text = await fs.readFile(path.join(cwd, '.env'), 'utf8');
    const m = /^\s*UPDATE_INSTALLS_ROOT\s*=\s*(.*?)\s*$/m.exec(text);
    const value = m?.[1]?.replace(/^(["'])(.*)\1$/, '$2');
    return value ? value : null;
  } catch {
    return null;
  }
}

export async function guardedStart(opts: {
  installsRoot: string | null;
  logger: Logger;
  restart: () => void;
  loadMain: () => Promise<StartMain>;
}): Promise<void> {
  const { installsRoot, logger } = opts;
  const layout: InstallLayout | null = installsRoot ? { installsRoot } : null;
  let restarted = false;
  const restart = () => {
    restarted = true;
    opts.restart();
  };

  if (layout) {
    // `current` gone or dangling (an install cut off mid-swap) and leftovers of that install.
    // shortcut: this only helps when something other than the service path (current/dist/boot.js) started us (that
    // path does not exist in that state); the service wrapper has to cover the rest.
    const hint = await readPendingUpdate(layout).then(
      (m) => m?.from,
      () => undefined
    );
    await repairInstallLayout(layout, hint).then(
      (to) => to && logger.error({ to }, 'current nije postojao; usmeren je na raniju verziju'),
      (err) => logger.error({ err }, 'Provera instalacionog rasporeda nije uspela')
    );
  }

  // undefined = "not counted here", so main falls back to counting the boot itself.
  const pending = layout ? await beginPendingBoot(layout, { logger, restart }) : undefined;
  if (restarted) return;

  let startMain: StartMain;
  try {
    startMain = await opts.loadMain();
  } catch (err) {
    // No marker: an ordinary crash, left visible as before. With one, the new version is the cause.
    if (!layout || !pending) throw err;
    const reason = `nova verzija se nije mogla učitati: ${err instanceof Error ? err.message : String(err)}`;
    // The marker stays when the rollback fails, so the next start tries again; the boot count it
    // already carries is what ends that.
    if (await rollBack(layout, pending, reason, { logger, restart, keepMarkerOnFailure: true }))
      return;
    throw err;
  }
  await startMain(pending, installsRoot);
}
