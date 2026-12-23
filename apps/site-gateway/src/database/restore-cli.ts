import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import util from 'node:util';
import { getDefaultDataDir } from '../config/index.js';
import { RestoreError, restoreDatabase } from './restore.js';

/**
 * Restore the gateway database from a snapshot, run with the gateway STOPPED:
 *   installed:  <root>\current\node\node.exe <root>\current\dist\database\restore-cli.js <backup.db>
 *               (started from <root>, the folder holding `.env`, `data` and `logs`)
 *   from source: pnpm db:restore -- <backup.db>
 * Both take `[--target <site-gateway.db>]`. Returns the exit code.
 *
 * Without --target the database is `<DATA_DIR>/site-gateway.db`, and DATA_DIR comes from the same
 * places the service reads it: the environment first, then the `.env` in the working directory.
 * A machine with neither is only trusted when the per-user default folder really holds a gateway
 * database; otherwise the restore is refused instead of writing into a folder the service never
 * reads.
 */

// Node's own parser, typed loosely because older @types/node lack it (same as config/index.ts).
const parseDotenv = (util as unknown as { parseEnv(text: string): Record<string, string> })
  .parseEnv;

/** DATA_DIR from `<cwd>/.env`, or undefined when there is no such file or it does not set one. */
function dataDirFromDotenv(cwd: string): string | undefined {
  try {
    const text = fs.readFileSync(path.join(cwd, '.env'), 'utf8');
    // Compared by code point, like config/index.ts: a Notepad BOM must not swallow the first key.
    const parsed = parseDotenv(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    return parsed.DATA_DIR ? path.resolve(cwd, parsed.DATA_DIR) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * True when this module is the script node was started with. `import.meta.url` is the REAL path
 * (node resolves symlinks and junctions), while argv[1] is as typed: through the installer's
 * `current` junction they differ, and a plain comparison silently exits 0 without doing anything.
 */
export function isMainModule(metaUrl: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(argv1)).href;
  } catch {
    return false;
  }
}

export function runRestoreCli(
  argv: string[],
  env: NodeJS.ProcessEnv,
  out: (line: string) => void = console.log,
  cwd: string = process.cwd()
): number {
  const args = argv.filter((a) => a !== '--');
  let explicitTarget: string | undefined;
  let targetFlagSeen = false;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--target') {
      targetFlagSeen = true;
      explicitTarget = args[++i];
    } else {
      positional.push(args[i]!);
    }
  }
  const backupPath = positional[0];

  if (!backupPath || positional.length > 1 || (targetFlagSeen && !explicitTarget)) {
    out('Upotreba: restore-cli <fajl-kopije.db> [--target <putanja do site-gateway.db>]');
    out('Pokrenite iz foldera gateway-a (gde su .env i data) i sa zaustavljenim gateway-om.');
    out('Stara baza se čuva kao .bak pored nje.');
    return 2;
  }

  let targetPath = explicitTarget;
  if (!targetPath) {
    const configured = env.DATA_DIR || dataDirFromDotenv(cwd);
    if (configured) {
      targetPath = path.join(configured, 'site-gateway.db');
    } else {
      const fallback = path.join(getDefaultDataDir(), 'site-gateway.db');
      if (!fs.existsSync(fallback)) {
        out(
          'Ne znam gde je baza: DATA_DIR nije postavljen ni u okruženju ni u .env u ovom folderu.'
        );
        out('Pokrenite iz foldera gateway-a (gde je .env) ili navedite --target <putanja>.');
        return 2;
      }
      targetPath = fallback;
    }
  }

  try {
    const { keptAs } = restoreDatabase({ backupPath, targetPath });
    out(`Baza je vraćena iz kopije: ${targetPath}`);
    out(keptAs ? `Stara baza je sačuvana kao: ${keptAs}` : 'Stare baze nije bilo.');
    out('Pokrenite gateway; migracije se izvršavaju pri pokretanju.');
    return 0;
  } catch (err) {
    if (err instanceof RestoreError) {
      out(`Vraćanje nije izvršeno [${err.code}]: ${err.message}`);
      return 1;
    }
    throw err;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = runRestoreCli(process.argv.slice(2), process.env);
}
