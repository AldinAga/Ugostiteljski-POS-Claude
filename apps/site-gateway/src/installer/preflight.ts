import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { lanUrls, routeAddress } from '../components/lan-urls.js';
import { GATEWAY_PORT, SERVICE_NAME } from './constants.js';

/**
 * The checks the Setup wizard runs before it installs anything. The wizard copies this file,
 * lan-urls.js and constants.js alone into its temp folder and runs them with the bundled node.exe,
 * so only Node built-ins may be imported here.
 *
 * Every check ends in a level and a Serbian sentence. A check whose own probe crashed is never
 * reported as ok: the owner would install onto a machine nobody actually looked at.
 */

export type Level = 'ok' | 'error' | 'warn';

export interface Check {
  id: 'os' | 'disk' | 'network' | 'profile' | 'cloud' | 'port';
  level: Level;
  title: string;
  fix: string;
}

export interface PreflightDeps {
  platform: () => NodeJS.Platform;
  release: () => string;
  env: Record<string, string | undefined>;
  statfs: (dir: string) => { bavail: number | bigint; bsize: number | bigint };
  networkInterfaces: () => ReturnType<typeof os.networkInterfaces>;
  /** NetworkCategory of each connected network: Public, Private or DomainAuthenticated. */
  networkCategories: () => Promise<string[]>;
  fetch: typeof fetch;
  /** Resolves when the port could be bound (and has been released again); rejects with the listen error. */
  probePort: (port: number) => Promise<void>;
  /** Local address of the interface that reaches the cloud, or null (lan-urls routeAddress). */
  routeAddress: (cloudUrl: string) => Promise<string | null>;
  /** True when the installed gateway service is in the RUNNING state. */
  serviceRunning: () => Promise<boolean>;
}

export interface PreflightOptions {
  cloudUrl: string;
  /** An installed gateway is being replaced, so our own service may hold the port. */
  upgrade: boolean;
  /** Only tests change this; the installed gateway always listens on GATEWAY_PORT. */
  port?: number;
}

const MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;
const CLOUD_TIMEOUT_MS = 5000;

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function checkOs(deps: PreflightDeps): Check {
  const arch = deps.env.PROCESSOR_ARCHITEW6432 || deps.env.PROCESSOR_ARCHITECTURE;
  const major = Number(deps.release().split('.')[0]);
  const ok = deps.platform() === 'win32' && arch === 'AMD64' && major === 10;
  return ok
    ? { id: 'os', level: 'ok', title: 'Windows 10/11, 64-bitni', fix: '' }
    : {
        id: 'os',
        level: 'error',
        title: `Nepodržan sistem (${deps.platform()} ${deps.release()}, ${arch ?? 'nepoznata arhitektura'})`,
        fix: 'Gateway traži Windows 10 ili 11, 64-bitni.',
      };
}

function checkDisk(deps: PreflightDeps): Check {
  const programData = deps.env.ProgramData || deps.env.PROGRAMDATA || 'C:\\ProgramData';
  const drive = path.win32.parse(programData).root.replace(/\\$/, '') || programData;
  const fix = `Oslobodite bar 2 GB na disku ${drive}.`;
  try {
    // statfs on the drive root: ProgramData\UgostiteljskiPOS does not exist before the install.
    const stats = deps.statfs(path.win32.parse(programData).root || programData);
    const free = Number(stats.bavail) * Number(stats.bsize);
    const gb = (free / 1024 ** 3).toFixed(1);
    return free >= MIN_FREE_BYTES
      ? { id: 'disk', level: 'ok', title: `Slobodno ${gb} GB na disku ${drive}`, fix: '' }
      : { id: 'disk', level: 'error', title: `Na disku ${drive} je slobodno samo ${gb} GB`, fix };
  } catch (err) {
    return {
      id: 'disk',
      level: 'error',
      title: `Slobodan prostor na disku ${drive} nije mogao da se proveri: ${reason(err)}`,
      fix,
    };
  }
}

function checkNetwork(addresses: string[]): Check {
  return addresses.length > 0
    ? { id: 'network', level: 'ok', title: `Lokalna mreža: ${addresses.join(', ')}`, fix: '' }
    : {
        id: 'network',
        level: 'error',
        title: 'Računar nije povezan na lokalnu mrežu',
        fix: 'Priključite mrežni kabl ili se povežite na Wi-Fi lokala.',
      };
}

const PROFILE_FIX =
  'Mreža je označena kao javna; u Podešavanja → Mreža i internet izaberite Privatna mreža, inače kase ne mogu da se povežu.';

async function checkProfile(deps: PreflightDeps): Promise<Check> {
  try {
    const categories = (await deps.networkCategories()).map((c) => c.trim().toLowerCase());
    // The firewall rule is profile=private only, so anything but Private (a domain network, or
    // no answer at all) leaves the tills outside it.
    if (categories.includes('public')) {
      return {
        id: 'profile',
        level: 'warn',
        title: 'Mreža je označena kao javna',
        fix: PROFILE_FIX,
      };
    }
    if (categories.length === 0 || categories.some((c) => c !== 'private')) {
      return {
        id: 'profile',
        level: 'warn',
        title: 'Mreža nije označena kao privatna',
        fix: 'U Podešavanja → Mreža i internet izaberite Privatna mreža, inače kase ne mogu da se povežu.',
      };
    }
    return { id: 'profile', level: 'ok', title: 'Mreža je privatna', fix: '' };
  } catch (err) {
    // A warn, like Public itself: the profile only decides whether tills get through the firewall.
    return {
      id: 'profile',
      level: 'warn',
      title: `Vrsta mreže nije mogla da se proveri: ${reason(err)}`,
      fix: 'Proverite da je u Podešavanja → Mreža i internet izabrana Privatna mreža.',
    };
  }
}

async function checkCloud(deps: PreflightDeps, cloudUrl: string): Promise<Check> {
  const fix = 'Proverite internet vezu ovog računara.';
  // Same route the running gateway uses (hard-lock.ts): CLOUD_API_URL + /api/v1/health/live.
  const url = `${cloudUrl.replace(/\/+$/, '')}/api/v1/health/live`;
  try {
    const response = await deps.fetch(url, { signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS) });
    return response.ok
      ? { id: 'cloud', level: 'ok', title: 'Server u oblaku je dostupan', fix: '' }
      : {
          id: 'cloud',
          level: 'error',
          title: `Server u oblaku je vratio grešku (HTTP ${response.status})`,
          fix,
        };
  } catch (err) {
    const timedOut =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    const cause =
      err instanceof Error && err.cause instanceof Error ? `: ${err.cause.message}` : '';
    return {
      id: 'cloud',
      level: 'error',
      title: timedOut
        ? `Server u oblaku: nema odgovora za ${CLOUD_TIMEOUT_MS / 1000} s`
        : `Server u oblaku: nema odgovora (${reason(err)}${cause})`,
      fix,
    };
  }
}

async function checkPort(deps: PreflightDeps, port: number, upgrade: boolean): Promise<Check> {
  try {
    await deps.probePort(port);
    return { id: 'port', level: 'ok', title: `Port ${port} je slobodan`, fix: '' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EADDRINUSE') {
      // Only our own running service may hold the port during an upgrade; any other listener
      // would survive the replacement and break the new gateway at start.
      const ours = upgrade && (await deps.serviceRunning().catch(() => false));
      return ours
        ? {
            id: 'port',
            level: 'ok',
            title: `Port ${port} koristi ga postojeći gateway; biće zamenjen`,
            fix: '',
          }
        : {
            id: 'port',
            level: 'error',
            title: `Port ${port} je zauzet (EADDRINUSE)`,
            fix: `Port ${port} koristi drugi program; zatvorite ga ili nas pozovite.`,
          };
    }
    if (code === 'EACCES') {
      return {
        id: 'port',
        level: 'error',
        title: `Port ${port} nije dozvoljen (EACCES)`,
        fix: `Port ${port} je rezervisan u Windows-u (često Hyper-V/Docker).`,
      };
    }
    return {
      id: 'port',
      level: 'error',
      title: `Port ${port} nije mogao da se proveri: ${reason(err)}`,
      fix: 'Pokrenite instalaciju ponovo; ako se greška ponovi, pozovite nas.',
    };
  }
}

export async function runPreflight(
  deps: PreflightDeps,
  opts: PreflightOptions
): Promise<{ checks: Check[]; addresses: string[] }> {
  const port = opts.port ?? GATEWAY_PORT;
  let addresses: string[] = [];
  let network: Check;
  try {
    // A WSL/Hyper-V switch sorts before the shop LAN; the route to the cloud tells them apart.
    const preferred = await deps.routeAddress(opts.cloudUrl).catch(() => null);
    // '' disables the GATEWAY_PUBLIC_URL override: the question is whether this PC has a LAN address.
    addresses = lanUrls(deps.networkInterfaces(), port, '', preferred);
    network = checkNetwork(addresses);
  } catch (err) {
    network = {
      id: 'network',
      level: 'error',
      title: `Mrežne kartice nisu mogle da se pročitaju: ${reason(err)}`,
      fix: 'Priključite mrežni kabl ili se povežite na Wi-Fi lokala.',
    };
  }

  const safe = (id: Check['id'], run: () => Check): Check => {
    try {
      return run();
    } catch (err) {
      return {
        id,
        level: 'error',
        title: `Provera nije uspela: ${reason(err)}`,
        fix: 'Pozovite nas.',
      };
    }
  };

  const [profile, cloud, portCheck] = await Promise.all([
    checkProfile(deps),
    checkCloud(deps, opts.cloudUrl),
    checkPort(deps, port, opts.upgrade),
  ]);
  return {
    checks: [safe('os', () => checkOs(deps)), checkDisk(deps), network, profile, cloud, portCheck],
    addresses,
  };
}

function bindAndRelease(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => server.close(() => resolve()));
  });
}

function readNetworkCategories(): Promise<string[]> {
  const script = 'Get-NetConnectionProfile | ForEach-Object { $_.NetworkCategory.ToString() }';
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: 15000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`${err.message}${stderr ? ` ${stderr.trim()}` : ''}`));
          return;
        }
        resolve(stdout.split(/\r?\n/).filter((line) => line.trim() !== ''));
      }
    );
  });
}

/**
 * `sc query` prints `STATE : 4  RUNNING`. The label and the word are localized on some Windows
 * versions, the number 4 is not, so match the number.
 */
export function parseServiceRunning(scOutput: string): boolean {
  return /:\s*4\s+\S+/.test(scOutput);
}

function readServiceRunning(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      'sc.exe',
      ['query', SERVICE_NAME],
      { timeout: 15000, windowsHide: true },
      (err, stdout) => {
        // Exit 1060 (no such service) or any failure: not a running gateway.
        resolve(!err && parseServiceRunning(stdout));
      }
    );
  });
}

export const defaultDeps: PreflightDeps = {
  serviceRunning: readServiceRunning,
  platform: () => process.platform,
  release: () => os.release(),
  env: process.env,
  statfs: (dir) => fs.statfsSync(dir),
  networkInterfaces: () => os.networkInterfaces(),
  networkCategories: readNetworkCategories,
  fetch: (input, init) => fetch(input, init),
  probePort: bindAndRelease,
  routeAddress: (cloudUrl) => routeAddress(cloudUrl),
};

/** One line per field set; a tab or newline inside a message would shift the wizard's columns. */
function field(text: string): string {
  return text.replace(/[\t\r\n]+/g, ' ');
}

export async function main(argv: string[], deps: PreflightDeps = defaultDeps): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      cloud: { type: 'string' },
      out: { type: 'string' },
      upgrade: { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (!values.cloud || !values.out) {
    throw new Error('Usage: node preflight.js --cloud <url> --out <file> [--upgrade]');
  }
  const { checks, addresses } = await runPreflight(deps, {
    cloudUrl: values.cloud,
    upgrade: values.upgrade ?? false,
  });
  const lines = [
    ...checks.map((c) => `${c.level}\t${field(c.title)}\t${field(c.fix)}`),
    ...addresses.map((a) => `addr\t${field(a)}`),
  ];
  // BOM so Inno's LoadStringsFromFile reads the diacritics as UTF-8 rather than the ANSI codepage.
  fs.writeFileSync(values.out, `\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
}

/** True only when node was started on this file, not when a test or another module imports it. */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    // realpath both ways: import.meta.url is already resolved through junctions such as current\.
    return (
      pathToFileURL(fs.realpathSync(entry)).href ===
      pathToFileURL(fs.realpathSync(new URL(import.meta.url))).href
    );
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exitCode = 1;
  });
}
