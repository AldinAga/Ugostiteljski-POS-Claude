/**
 * The installer's configure and uninstall step: the only code that changes the system (service,
 * firewall, ACL, `.env`). Inno Setup only copies files and runs this with the bundled node.exe:
 *
 *   node configure.js --app <app> --root <root> --version <v> [--upgrade]
 *   node configure.js --uninstall --app <app> --root <root>
 *
 * Every command, exit code and stderr goes to `{root}\logs\install.log`. On any failure one
 * Serbian line goes to `{root}\logs\install-last-error.txt` and the exit code is non-zero, so
 * the wizard can never show "Gotovo" over a half-configured machine.
 */
import { execFile } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  promises as fsp,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { pointCurrentAt } from '../update/update-installer.js';
import { FIREWALL_RULE_NAME, GATEWAY_PORT, LOCAL_SERVICE_SID, SERVICE_NAME } from './constants.js';

// The pure builders below produce Windows paths whatever OS the tests run on.
const win = path.win32;

const SYSTEM_SID = 'S-1-5-18';
const ADMINISTRATORS_SID = 'S-1-5-32-544';

// ---------------------------------------------------------------------------------------------
// .env

/** Keys taken from installer-defaults.json only when the owner's `.env` does not have them. */
const SET_IF_ABSENT = [
  'CLOUD_API_URL',
  'CENTRAL_ADMIN_URL',
  'CENTRAL_ADMIN_ROOT_KEYSET',
  'EMPLOYEE_ASSERTION_PUBLIC_KEY',
  'UPDATE_TRUSTED_PUBLIC_KEY',
  'LOG_LEVEL',
] as const;

export type EnvDefaults = Partial<Record<string, string>>;

export interface EnvPaths {
  root: string;
  version: string;
}

// The key of a dotenv assignment. Only the key is read; the line itself is kept verbatim, so a
// value with `=`, quotes or `#` is never re-serialized. (`\s` also swallows a Notepad BOM.)
// shortcut: a continuation line of a multi-line quoted value that itself starts with `KEY=` would
// be read as an assignment; upgrade to a real dotenv tokenizer if multi-line values appear.
const ASSIGNMENT = /^\s*(?:export\s+)?([\w.-]+)\s*=/;

/** Serializes a value so dotenv reads it back unchanged (it cuts unquoted values at `#`). */
function envLiteral(key: string, value: string): string {
  if (/[\r\n]/.test(value)) throw new Error(`${key}: a value may not contain a line break`);
  if (/^[^\s'"`#](?:[^#]*\S)?$/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  throw new Error(`${key}: a value with both # or spaces and a ' cannot be written safely`);
}

/** The root keyset may arrive as JSON (the output of /v1/keys); the gateway accepts base64 of it. */
function keysetAsBase64(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    JSON.parse(trimmed);
    return Buffer.from(trimmed, 'utf8').toString('base64');
  }
  const compact = trimmed.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+=*$/.test(compact)) {
    throw new Error('CENTRAL_ADMIN_ROOT_KEYSET is neither JSON nor base64');
  }
  return compact;
}

/**
 * Merges the installer's keys into the owner's `.env` text. Installer-owned keys are rewritten in
 * place (first occurrence; later duplicates dropped, since dotenv would let the last one win);
 * set-if-absent keys never override the owner; every other line is kept verbatim and in order.
 */
export function mergeEnv(existingText: string, defaults: EnvDefaults, paths: EnvPaths): string {
  for (const key of Object.keys(defaults)) {
    if (key === 'CENTRAL_ADMIN_ALLOW_INSECURE') {
      throw new Error(
        'installer defaults carry CENTRAL_ADMIN_ALLOW_INSECURE; it is staging-only and is never written'
      );
    }
    if (!(SET_IF_ABSENT as readonly string[]).includes(key)) {
      throw new Error(`installer defaults carry ${key}, which the installer does not own`);
    }
  }

  const always: Record<string, string> = {
    NODE_ENV: 'production',
    PORT: String(GATEWAY_PORT),
    HOST: '0.0.0.0',
    DATA_DIR: win.join(paths.root, 'data'),
    POS_WEB_DIST: win.join(paths.root, 'current', 'web', 'pos'),
    KDS_WEB_DIST: win.join(paths.root, 'current', 'web', 'kds'),
    UPDATE_INSTALLS_ROOT: paths.root,
    UPDATE_CURRENT_VERSION: paths.version,
  };
  const ifAbsent: Record<string, string> = { LOG_LEVEL: 'info' };
  for (const key of SET_IF_ABSENT) {
    const value = defaults[key];
    if (value === undefined) continue;
    ifAbsent[key] = key === 'CENTRAL_ADMIN_ROOT_KEYSET' ? keysetAsBase64(value) : value;
  }

  const eol = existingText.includes('\r\n') ? '\r\n' : '\n';
  const lines = existingText === '' ? [] : existingText.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const key = ASSIGNMENT.exec(line)?.[1];
    if (key !== undefined && key in always) {
      if (!seen.has(key)) out.push(`${key}=${envLiteral(key, always[key]!)}`);
      seen.add(key);
      continue;
    }
    if (key !== undefined) seen.add(key);
    out.push(line);
  }
  for (const [key, value] of [...Object.entries(always), ...Object.entries(ifAbsent)]) {
    if (!seen.has(key)) out.push(`${key}=${envLiteral(key, value)}`);
  }
  return out.join(eol) + eol;
}

interface EnvWriteOps {
  writeFile: (file: string, data: string, encoding: 'utf8') => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  rm: (file: string, opts: { force: boolean }) => Promise<void>;
}

/** Temp file + rename: a failed write can never truncate the owner's existing `.env`. */
export async function writeEnvAtomic(
  envPath: string,
  text: string,
  ops: Partial<EnvWriteOps> = {}
): Promise<void> {
  const { writeFile, rename, rm } = { ...(fsp as unknown as EnvWriteOps), ...ops };
  const tmp = `${envPath}.tmp`;
  try {
    await writeFile(tmp, text, 'utf8');
    await rename(tmp, envPath);
  } catch (err) {
    try {
      await rm(tmp, { force: true });
    } catch {
      // Keep the original write/rename error; the destination was never truncated.
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// WinSW

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renderWinswXml({ app, root }: { app: string; root: string }): string {
  const e = xmlEscape;
  return [
    '<service>',
    `  <id>${e(SERVICE_NAME)}</id>`,
    `  <name>${e('Ugostiteljski POS Gateway')}</name>`,
    `  <description>${e('Lokalni gateway za kasu i kuhinju (Ugostiteljski POS).')}</description>`,
    `  <executable>${e(win.join(app, 'node', 'node.exe'))}</executable>`,
    `  <arguments>${e(`"${win.join(root, 'current', 'dist', 'main.js')}"`)}</arguments>`,
    `  <workingdirectory>${e(root)}</workingdirectory>`,
    `  <logpath>${e(win.join(root, 'logs'))}</logpath>`,
    '  <log mode="roll-by-size">',
    '    <sizeThreshold>10240</sizeThreshold>',
    '    <keepFiles>8</keepFiles>',
    '  </log>',
    '  <stoptimeout>20 sec</stoptimeout>',
    '</service>',
    '',
  ].join('\r\n');
}

// ---------------------------------------------------------------------------------------------
// Steps

export interface Step {
  /** Serbian: shown to the owner when this step fails. */
  label: string;
  file: string;
  args: string[];
  okExitCodes: number[];
}

// WinSW stop/uninstall may meet a service that is already stopped (1062) or absent (1060), e.g.
// when a previous install failed halfway; both still mean "not running / not registered".
const STOP_OK = [0, 1060, 1062];
const firewallDelete = (label: string): Step => ({
  label,
  file: 'netsh',
  args: ['advfirewall', 'firewall', 'delete', 'rule', `name=${FIREWALL_RULE_NAME}`],
  // netsh exits 1 when no rule matched.
  okExitCodes: [0, 1],
});

function serviceExe(app: string): string {
  return win.join(app, 'service', `${SERVICE_NAME}.exe`);
}

export function installSteps({
  app,
  root,
  upgrade,
}: {
  app: string;
  root: string;
  upgrade: boolean;
}): Step[] {
  const svc = serviceExe(app);
  const steps: Step[] = [];
  if (upgrade) {
    steps.push(
      { label: 'Zaustavljanje stare usluge', file: svc, args: ['stop'], okExitCodes: STOP_OK },
      { label: 'Uklanjanje stare usluge', file: svc, args: ['uninstall'], okExitCodes: STOP_OK }
    );
  }
  steps.push(
    { label: 'Registrovanje usluge', file: svc, args: ['install'], okExitCodes: [0] },
    {
      label: 'Podešavanje automatskog pokretanja i naloga LocalService',
      file: 'sc.exe',
      // sc.exe wants `start=` and its value as separate tokens. The password is an empty
      // argument, which execFile passes as "" on the command line.
      args: [
        'config',
        SERVICE_NAME,
        'start=',
        'auto',
        'obj=',
        'NT AUTHORITY\\LocalService',
        'password=',
        '',
      ],
      okExitCodes: [0],
    },
    {
      label: 'Podešavanje ponovnog pokretanja posle pada',
      file: 'sc.exe',
      args: [
        'failure',
        SERVICE_NAME,
        'reset=',
        '86400',
        'actions=',
        'restart/5000/restart/10000/restart/60000',
      ],
      okExitCodes: [0],
    },
    {
      // Without the flag Windows only restarts on a crash, not on a non-zero exit (self-restart).
      label: 'Ponovno pokretanje i posle izlaza sa greškom',
      file: 'sc.exe',
      args: ['failureflag', SERVICE_NAME, '1'],
      okExitCodes: [0],
    },
    firewallDelete('Brisanje starog pravila zaštitnog zida'),
    {
      label: `Otvaranje porta ${GATEWAY_PORT} u zaštitnom zidu (privatne mreže)`,
      file: 'netsh',
      args: [
        'advfirewall',
        'firewall',
        'add',
        'rule',
        `name=${FIREWALL_RULE_NAME}`,
        'dir=in',
        'action=allow',
        'protocol=TCP',
        `localport=${GATEWAY_PORT}`,
        'profile=private',
      ],
      okExitCodes: [0],
    },
    {
      // DPAPI LocalMachine scope means the ACL is the real protection of cloud-link.json.
      label: 'Podešavanje prava pristupa nad folderom podataka',
      file: 'icacls',
      args: [
        root,
        '/inheritance:r',
        '/grant:r',
        `*${SYSTEM_SID}:(OI)(CI)F`,
        `*${ADMINISTRATORS_SID}:(OI)(CI)F`,
        `*${LOCAL_SERVICE_SID}:(OI)(CI)M`,
      ],
      okExitCodes: [0],
    },
    { label: 'Pokretanje usluge', file: svc, args: ['start'], okExitCodes: [0] }
  );
  return steps;
}

export function uninstallSteps({ app }: { app: string; root: string }): Step[] {
  const svc = serviceExe(app);
  return [
    { label: 'Zaustavljanje usluge', file: svc, args: ['stop'], okExitCodes: STOP_OK },
    { label: 'Uklanjanje usluge', file: svc, args: ['uninstall'], okExitCodes: STOP_OK },
    firewallDelete('Brisanje pravila zaštitnog zida'),
  ];
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type Exec = (file: string, args: string[]) => Promise<ExecResult>;

export type StepsResult =
  { ok: true } | { ok: false; label: string; exitCode?: number; stderr: string };

function commandLine(file: string, args: string[]): string {
  return [file, ...args.map((a) => (a === '' || /[\s"]/.test(a) ? JSON.stringify(a) : a))].join(
    ' '
  );
}

/** Runs steps in order; only a listed exit code counts as success. Stops at the first failure. */
export async function runSteps(
  steps: Step[],
  exec: Exec,
  log: (line: string) => void
): Promise<StepsResult> {
  for (const step of steps) {
    log(`> ${step.label}: ${commandLine(step.file, step.args)}`);
    let result: ExecResult;
    try {
      result = await exec(step.file, step.args);
    } catch (err) {
      const stderr = err instanceof Error ? err.message : String(err);
      log('  izlazni kod nije dostupan');
      log(`  stderr: ${stderr}`);
      return { ok: false, label: step.label, stderr };
    }
    log(`  izlazni kod ${result.exitCode}`);
    if (result.stdout.trim()) log(`  stdout: ${result.stdout.trim()}`);
    log(`  stderr: ${result.stderr.trim() || '(prazno)'}`);
    if (!step.okExitCodes.includes(result.exitCode)) {
      return { ok: false, label: step.label, exitCode: result.exitCode, stderr: result.stderr };
    }
  }
  return { ok: true };
}

/** No shell: execFile passes argv to the program exactly as built above. */
export const execFileExec: Exec = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { windowsHide: true, timeout: 120_000, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout, stderr });
          return;
        }
        if (typeof error.code === 'number' || error.killed) {
          const reason = error.killed
            ? `${stderr}${stderr.endsWith('\n') || stderr === '' ? '' : '\n'}komanda je istekla`
            : stderr;
          // A timed-out process has no useful exit code; -1 is never in an ok list.
          resolve({
            exitCode: typeof error.code === 'number' ? error.code : -1,
            stdout,
            stderr: reason,
          });
          return;
        }
        reject(error);
      }
    );
  });

/** Polls until the URL answers 2xx. A timeout is reported as false, never as success. */
export async function waitForLive(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
  intervalMs = 1000
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const remaining = deadline - Date.now();
      const res = await fetchImpl(url, {
        signal: AbortSignal.timeout(Math.max(1, Math.min(2000, remaining))),
      });
      if (res.ok) return true;
    } catch {
      // not listening yet
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) {
      await new Promise((r) => setTimeout(r, Math.min(intervalMs, remaining)));
    }
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// CLI

function failureLine(r: Extract<StepsResult, { ok: false }>, logFile: string): string {
  const code = r.exitCode === undefined ? 'nije pokrenuto' : `izlazni kod ${r.exitCode}`;
  return `Korak „${r.label}” nije uspeo (${code}). Detalji su u ${logFile}.`;
}

export interface ConfigureDependencies {
  exec?: Exec;
  waitForLive?: (url: string, timeoutMs: number) => Promise<boolean>;
  pointCurrentAt?: typeof pointCurrentAt;
}

function optionValue(argv: string[], name: string): string | undefined {
  let value: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === name && i + 1 < argv.length && !argv[i + 1]!.startsWith('--')) {
      value = argv[i + 1];
    } else if (argv[i]?.startsWith(`${name}=`)) value = argv[i]!.slice(name.length + 1);
  }
  return value;
}

export async function main(
  argv: string[],
  dependencies: ConfigureDependencies = {}
): Promise<number> {
  // Find the log root before strict parsing so even a malformed invocation records its reason.
  const root = optionValue(argv, '--root');
  if (!root) throw new Error('Nedostaje --root.');
  const logs = path.join(root, 'logs');
  mkdirSync(logs, { recursive: true });
  const logFile = path.join(logs, 'install.log');
  const errFile = path.join(logs, 'install-last-error.txt');
  rmSync(errFile, { force: true });
  const log = (line: string) =>
    appendFileSync(logFile, `[${new Date().toISOString()}] ${line}\n`, 'utf8');
  const fail = (line: string): number => {
    log(`GREŠKA: ${line}`);
    writeFileSync(errFile, `${line}\n`, 'utf8');
    return 1;
  };

  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        app: { type: 'string' },
        root: { type: 'string' },
        version: { type: 'string' },
        upgrade: { type: 'boolean' },
        uninstall: { type: 'boolean' },
      },
      strict: true,
    });
    log(`configure ${argv.join(' ')}`);
    const app = values.app;
    if (!app) return fail('Nedostaje putanja programa (--app).');

    if (values.uninstall) {
      const r = await runSteps(
        uninstallSteps({ app, root }),
        dependencies.exec ?? execFileExec,
        log
      );
      if (!r.ok) return fail(failureLine(r, logFile));
      log('Uklanjanje završeno.');
      return 0;
    }

    const version = values.version;
    if (!version || !/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(version) || version.includes('..')) {
      return fail(`Neispravna verzija (--version): „${version ?? ''}”.`);
    }
    const installDir = path.join(root, 'installs', version);
    if (!existsSync(installDir)) return fail(`Nedostaje folder verzije: ${installDir}.`);

    mkdirSync(path.join(root, 'data'), { recursive: true });

    const defaults = JSON.parse(
      readFileSync(path.join(installDir, 'installer-defaults.json'), 'utf8')
    ) as EnvDefaults;
    const envPath = path.join(root, '.env');
    const existing = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
    await writeEnvAtomic(envPath, mergeEnv(existing, defaults, { root, version }));
    log(`.env upisan: ${envPath}`);

    await (dependencies.pointCurrentAt ?? pointCurrentAt)({ installsRoot: root }, version);
    log(`current -> ${installDir}`);

    const xmlPath = path.join(app, 'service', `${SERVICE_NAME}.xml`);
    writeFileSync(xmlPath, renderWinswXml({ app, root }), 'utf8');
    log(`WinSW konfiguracija upisana: ${xmlPath}`);

    const r = await runSteps(
      installSteps({ app, root, upgrade: values.upgrade === true }),
      dependencies.exec ?? execFileExec,
      log
    );
    if (!r.ok) return fail(failureLine(r, logFile));

    const liveUrl = `http://127.0.0.1:${GATEWAY_PORT}/live`;
    if (!(await (dependencies.waitForLive ?? waitForLive)(liveUrl, 60_000))) {
      return fail(
        `Usluga je pokrenuta, ali gateway se nije javio na ${liveUrl} za 60 sekundi. Detalji su u ${logs}.`
      );
    }
    log('Podešavanje završeno.');
    return 0;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (err instanceof Error && err.stack) log(err.stack);
    return fail(`Podešavanje nije uspelo: ${reason.replace(/\s+/g, ' ')} Detalji su u ${logFile}.`);
  }
}

/** True only when this file is the entry script. Realpath both: Inno may start it via `current`. */
export function isEntryScript(entry = process.argv[1], moduleUrl = import.meta.url): boolean {
  if (!entry) return false;
  try {
    const a = realpathSync(entry);
    const b = realpathSync(fileURLToPath(moduleUrl));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (isEntryScript()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      // Reached only when even the log folder could not be written.
      process.stderr.write(`Podešavanje nije uspelo: ${String(err)}\n`);
      process.exitCode = 1;
    }
  );
}
