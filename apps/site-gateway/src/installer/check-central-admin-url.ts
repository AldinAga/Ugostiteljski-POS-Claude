/**
 * Run by Setup with the bundled node.exe, before anything is installed:
 *
 *   node check-central-admin-url.js --defaults <installer-defaults.json> --url <address> --out <file>
 *
 * Writes one tab-separated line to <file> for gateway.iss to read:
 *   ok <TAB> normalized address <TAB> 1 if the host is not admin.ald1n.com or the port is not the default (warn the owner), else 0
 *   error <TAB> the Serbian reason
 * A second mode, `--existing-env <.env path> --out <file>`, writes `existing <TAB> address` with the
 * CENTRAL_ADMIN_URL of an installed gateway (empty when none), read by the same parser configure.js
 * uses, so an upgrade proposes what mergeEnv would keep.
 * The exit code is 0 whenever a line was written. The rules are those of central-admin-url.js;
 * Setup has none of its own. Only node:* and ./central-admin-url.js may be imported here: both
 * files are all Setup unpacks for this check.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  checkCentralAdminUrl,
  existingCentralAdminUrl,
  parseInstallerDefaults,
} from './central-admin-url.js';

export function checkLine(defaultsText: string, address: string): string {
  const value = address.trim();
  if (!value) return 'error\tUpišite adresu Centralnog Admina.';
  let buildEnv;
  try {
    buildEnv = parseInstallerDefaults(defaultsText).buildEnv;
  } catch (error) {
    return `error\tPodešavanja ovog Setup-a nisu ispravna: ${(error as Error).message}`;
  }
  const checked = checkCentralAdminUrl(value, buildEnv);
  if (!checked.ok) return `error\tAdresa Centralnog Admina ${checked.problem}.`;
  return `ok\t${checked.url}\t${checked.foreign ? '1' : '0'}`;
}

export function run(argv: string[]): number {
  const { values } = parseArgs({
    args: argv,
    options: {
      defaults: { type: 'string' },
      url: { type: 'string' },
      out: { type: 'string' },
      'existing-env': { type: 'string' },
    },
    strict: true,
  });
  if (!values.out) return 2;
  if (values['existing-env'] !== undefined) {
    let envText = '';
    try {
      envText = readFileSync(values['existing-env'], 'utf8');
    } catch {
      // No .env (a first install) means no existing address.
    }
    writeFileSync(values.out, `\uFEFFexisting\t${existingCentralAdminUrl(envText)}\n`, 'utf8');
    return 0;
  }
  if (!values.defaults || values.url === undefined) return 2;
  let defaultsText = '';
  try {
    defaultsText = readFileSync(values.defaults, 'utf8');
  } catch {
    // checkLine reports an unreadable defaults file as an error line.
  }
  // A BOM, so Inno Setup's LoadStringsFromFile reads the Serbian letters as UTF-8, not ANSI.
  writeFileSync(values.out, `\uFEFF${checkLine(defaultsText, values.url)}\n`, 'utf8');
  return 0;
}

// Only when run as a script, so the test can import checkLine.
if (process.argv[1] && /check-central-admin-url\.js$/.test(process.argv[1])) {
  process.exitCode = run(process.argv.slice(2));
}
