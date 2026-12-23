import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getDefaultDataDir } from '../config/index.js';
import { RestoreError, restoreDatabase } from './restore.js';

/**
 * `pnpm db:restore -- <backup.db> [--target <site-gateway.db>]`, run with the gateway STOPPED.
 * Without --target the database is `<DATA_DIR>/site-gateway.db`, the same place the gateway
 * resolves (DATA_DIR from the environment, else the per-user default). Returns the exit code.
 */
export function runRestoreCli(
  argv: string[],
  env: NodeJS.ProcessEnv,
  out: (line: string) => void = console.log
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
    out('Upotreba: pnpm db:restore -- <fajl-kopije.db> [--target <putanja do site-gateway.db>]');
    out('Gateway mora biti zaustavljen. Stara baza se čuva kao .bak pored nje.');
    return 2;
  }
  const targetPath =
    explicitTarget ?? path.join(env.DATA_DIR ?? getDefaultDataDir(), 'site-gateway.db');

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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runRestoreCli(process.argv.slice(2), process.env);
}
