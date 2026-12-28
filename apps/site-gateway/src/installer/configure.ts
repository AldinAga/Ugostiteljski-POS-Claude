/**
 * The installer's configure and uninstall step: the only code that changes the system (service,
 * firewall, ACL, `.env`). Inno Setup only copies files and runs this with the bundled node.exe:
 *
 *   node configure.js --app <app> --root <root> --version <v> [--upgrade]
 *                     [--central-admin-url <url>]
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
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { pointCurrentAt } from '../update/update-installer.js';
import {
  checkCentralAdminUrl,
  ENV_ASSIGNMENT,
  parseInstallerDefaults,
} from './central-admin-url.js';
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
const ASSIGNMENT = ENV_ASSIGNMENT;

/** Serializes a value so dotenv reads it back unchanged (it cuts unquoted values at `#`). */
function envLiteral(key: string, value: string): string {
  if (/[\r\n]/.test(value)) throw new Error(`${key}: a value may not contain a line break`);
  if (/^[^\s'"`#](?:[^#]*\S)?$/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  throw new Error(`${key}: a value with both # or spaces and a ' cannot be written safely`);
}

/**
 * Everything configure.js can decide before it touches the machine, from the text of
 * installer-defaults.json and the address from the wizard (`--central-admin-url`, undefined when
 * none was typed). The build environment comes only from the defaults file, never from a flag.
 * Pure, so it is tested on every OS; the rules themselves live in central-admin-url.js.
 */
export function prepareInstallEnv(
  defaultsText: string,
  typedUrl: string | undefined,
  existingEnv: string,
  paths: EnvPaths
): { ok: true; envText: string } | { ok: false; problem: string } {
  const { buildEnv, env } = parseInstallerDefaults(defaultsText);
  const typed = typedUrl?.trim();
  let centralAdminUrl: string | undefined;
  if (typed) {
    const checked = checkCentralAdminUrl(typed, buildEnv);
    if (!checked.ok) {
      return { ok: false, problem: `Adresa Centralnog Admina ${checked.problem}: „${typed}”.` };
    }
    centralAdminUrl = checked.url;
  }
  // A production Setup turns the mock-profile guard on in every installed .env: without it a mock
  // fiscal profile at a real restaurant closes sales with MOCK- numbers as if they succeeded. A
  // staging Setup (a test install) leaves the key alone, so a mock profile still works there.
  return {
    ok: true,
    envText: mergeEnv(existingEnv, env, paths, {
      centralAdminUrl,
      fiscalProduction: buildEnv === 'production',
    }),
  };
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
 * place (first occurrence; later duplicates dropped, since util.parseEnv lets the last one win);
 * set-if-absent keys never override the owner (an empty `KEY=` counts as absent); every other
 * line is kept verbatim and in order. `overrides.centralAdminUrl` is the address the owner
 * confirmed in the wizard: it replaces whatever `.env` holds.
 */
export function mergeEnv(
  existingText: string,
  defaults: EnvDefaults,
  paths: EnvPaths,
  overrides: { centralAdminUrl?: string; fiscalProduction?: boolean } = {}
): string {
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
  // Rewritten, not set-if-absent: an owner's 0 or a typo must not leave a real restaurant without the guard.
  if (overrides.fiscalProduction) always.FISCAL_PRODUCTION = '1';
  const ifAbsent: Record<string, string> = { LOG_LEVEL: 'info' };
  for (const key of SET_IF_ABSENT) {
    const value = defaults[key];
    if (value === undefined) continue;
    ifAbsent[key] = key === 'CENTRAL_ADMIN_ROOT_KEYSET' ? keysetAsBase64(value) : value;
  }
  if (overrides.centralAdminUrl) {
    delete ifAbsent.CENTRAL_ADMIN_URL;
    always.CENTRAL_ADMIN_URL = overrides.centralAdminUrl;
  }

  const eol = existingText.includes('\r\n') ? '\r\n' : '\n';
  const lines = existingText === '' ? [] : existingText.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const assignment = ASSIGNMENT.exec(line);
    const key = assignment?.[1];
    if (
      key !== undefined &&
      key in ifAbsent &&
      /^\s*(?:''|"")?\s*(?:#.*)?$/.test(line.slice(assignment![0].length))
    ) {
      // `KEY=` with nothing after it is "absent" for EVERY installer-defaulted key (a blank
      // CENTRAL_ADMIN_URL or CENTRAL_ADMIN_ROOT_KEYSET would keep the gateway locked; a blank
      // LOG_LEVEL becomes "info", which is what an empty one means anyway). Keys the build has no
      // default for are left alone.
      if (!seen.has(key)) out.push(`${key}=${envLiteral(key, ifAbsent[key]!)}`);
      seen.add(key);
      continue;
    }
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

/** Writes and fsyncs before close, so the rename below can never publish a file that is still only in cache. */
async function writeFileDurable(file: string, data: string, encoding: 'utf8'): Promise<void> {
  const handle = await fsp.open(file, 'wx');
  try {
    await handle.writeFile(data, encoding);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Temp file + rename: a failed write can never truncate the owner's existing `.env`. */
export async function writeEnvAtomic(
  envPath: string,
  text: string,
  ops: Partial<EnvWriteOps> = {}
): Promise<void> {
  const { writeFile, rename, rm } = {
    ...(fsp as unknown as EnvWriteOps),
    writeFile: writeFileDurable,
    ...ops,
  };
  // Unique and exclusive ('wx'): a pre-planted `.env.tmp` link is never written through.
  const tmp = `${envPath}.${randomBytes(6).toString('hex')}.tmp`;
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
    `  <arguments>${e(`"${win.join(root, 'current', 'dist', 'boot.js')}"`)}</arguments>`,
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
  /**
   * Runs first; the step itself runs only when the probe says the thing exists. Needed because
   * netsh exits 1 both for "no such rule" and for "access denied", so a delete cannot tell them
   * apart; the probe can, and the delete is then checked strictly.
   */
  probe?: { file: string; args: string[]; presentExitCodes: number[]; absentExitCodes: number[] };
  /** Inspects a successful run; a returned Serbian sentence turns it into a failure. */
  check?: (result: ExecResult) => string | null;
}

// WinSW stop/uninstall may meet a service that is already stopped (1062) or absent (1060), e.g.
// when a previous install failed halfway; both still mean "not running / not registered".
const STOP_OK = [0, 1060, 1062];
const firewallDelete = (label: string): Step => ({
  label,
  file: 'netsh',
  args: ['advfirewall', 'firewall', 'delete', 'rule', `name=${FIREWALL_RULE_NAME}`],
  okExitCodes: [0],
  probe: {
    file: 'netsh',
    args: ['advfirewall', 'firewall', 'show', 'rule', `name=${FIREWALL_RULE_NAME}`],
    presentExitCodes: [0],
    absentExitCodes: [1],
  },
});

function serviceExe(app: string): string {
  return win.join(app, 'service', `${SERVICE_NAME}.exe`);
}

/**
 * After `icacls <root>` the folder must be reachable by SYSTEM, Administrators and LocalService
 * only. Counts the entries instead of matching names: the names are localized, the count is not.
 * The English deny list below is only a second net; the language-independent allow-list over SIDs
 * is `checkAclSddl`, run on `icacls /save` output.
 */
export function checkAcl(root: string, icaclsOutput: string): string | null {
  const principals: string[] = [];
  for (const raw of icaclsOutput.split(/\r?\n/)) {
    let line = raw.trim();
    const at = line.toLowerCase().indexOf(root.toLowerCase());
    if (at === 0) line = line.slice(root.length).trim();
    const principal = /^(.+?):\(/.exec(line)?.[1];
    // icacls prints one line per ACE, so a principal with two inheritance flags appears twice
    // (seen on Windows 11: BUILTIN\Administrators listed on two lines).
    if (principal && !principals.includes(principal)) principals.push(principal);
  }
  const open = principals.some((p) =>
    /\b(everyone|users|authenticated users|creator owner)\b/i.test(p)
  );
  return principals.length === 3 && !open
    ? null
    : `Prava pristupa nad folderom ${root} nisu ograničena na SYSTEM, Administratore i LocalService (nađeno: ${principals.join(', ') || 'ništa'}).`;
}

// SDDL trustees (alias and full SID) of the only three principals allowed on the folder.
const ALLOWED_TRUSTEES = new Map([
  ['SY', SYSTEM_SID],
  [SYSTEM_SID, SYSTEM_SID],
  ['BA', ADMINISTRATORS_SID],
  [ADMINISTRATORS_SID, ADMINISTRATORS_SID],
  ['LS', LOCAL_SERVICE_SID],
  [LOCAL_SERVICE_SID, LOCAL_SERVICE_SID],
]);

/**
 * Language-independent ACL check on the text `icacls <root> /save <file>` writes (path line, then
 * the DACL as SDDL with SIDs): every ACE must name SYSTEM, Administrators or LocalService, and all
 * three must be present. A localized "Everyone"/"Users" is an unknown SID here, so it is refused.
 */
export function checkAclSddl(root: string, saved: string): string | null {
  const dacl = saved.split(/\r?\n/).find((l) => /^\uFEFF?D:[A-Z]*\(/.test(l.trim()));
  const trustees = [...(dacl ?? '').matchAll(/\(([^()]*)\)/g)].map(
    (m) => m[1]!.split(';')[5]?.toUpperCase() ?? ''
  );
  // icacls /save may or may not carry the owner; when it does, only SYSTEM/Administrators pass.
  const owner = /(?:^|\r?\n)\uFEFF?O:([^:\r\n]*?)(?:G:|D:|S:|$|\r?\n)/
    .exec(saved)?.[1]
    ?.toUpperCase();
  if (owner !== undefined && !['SY', 'BA', SYSTEM_SID, ADMINISTRATORS_SID].includes(owner)) {
    return `Vlasnik foldera ${root} nije SYSTEM ni Administratori (${owner}).`;
  }
  const found = new Set<string>();
  const foreign: string[] = [];
  for (const t of trustees) {
    const sid = ALLOWED_TRUSTEES.get(t);
    if (sid) found.add(sid);
    else foreign.push(t || '?');
  }
  return foreign.length === 0 && found.size === 3
    ? null
    : `Prava pristupa nad folderom ${root} nisu ograničena na SYSTEM, Administratore i LocalService (SID-ovi: ${trustees.join(', ') || 'ništa'}).`;
}

/** `icacls /save` writes UTF-16LE; fall back to UTF-8 so a differently encoded file is still read. */
function readSavedAcl(file: string): string {
  const buf = readFileSync(file);
  return buf.includes(0) ? buf.toString('utf16le') : buf.toString('utf8');
}

/** First step of an install: secrets written afterwards are never world-readable. */
export function aclSteps({ root }: { root: string }): Step[] {
  return [
    {
      // A folder pre-created by someone else keeps that owner through /grant, and an owner can
      // always rewrite the ACL; take ownership first (exit 0 is the proof, /save has no owner).
      label: 'Preuzimanje vlasništva nad folderom podataka',
      file: 'icacls',
      args: [root, '/setowner', `*${ADMINISTRATORS_SID}`],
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
    {
      label: 'Provera prava pristupa nad folderom podataka',
      file: 'icacls',
      args: [root],
      okExitCodes: [0],
      check: (r) => checkAcl(root, r.stdout),
    },
    {
      label: 'Provera prava pristupa po SID-ovima',
      file: 'icacls',
      args: [root, '/save', win.join(root, 'logs', 'acl-check.txt')],
      okExitCodes: [0],
      check: () => checkAclSddl(root, readSavedAcl(win.join(root, 'logs', 'acl-check.txt'))),
    },
  ];
}

/** Upgrade only: the old service must be gone before `current` and `.env` are touched. */
export function retireSteps({ app }: { app: string }): Step[] {
  const svc = serviceExe(app);
  return [
    { label: 'Zaustavljanje stare usluge', file: svc, args: ['stop'], okExitCodes: STOP_OK },
    { label: 'Uklanjanje stare usluge', file: svc, args: ['uninstall'], okExitCodes: STOP_OK },
  ];
}

export function serviceSteps({ app }: { app: string }): Step[] {
  const svc = serviceExe(app);
  const steps: Step[] = [];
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
        // Tablets and the kitchen screen sit in the same subnet; nothing routed gets in.
        'remoteip=LocalSubnet',
        `program=${win.join(app, 'node', 'node.exe')}`,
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
  | { ok: true }
  | {
      ok: false;
      /** Position of the failed step in the list that was run. */
      index: number;
      label: string;
      exitCode?: number;
      stderr: string;
      /** Serbian reason when the command ran but its outcome was wrong (see Step.check). */
      reason?: string;
    };

function commandLine(file: string, args: string[]): string {
  return [file, ...args.map((a) => (a === '' || /[\s"]/.test(a) ? JSON.stringify(a) : a))].join(
    ' '
  );
}

/** Runs one command and logs it; a spawn error comes back as `error`, never as a thrown value. */
async function logged(
  exec: Exec,
  log: (line: string) => void,
  title: string,
  file: string,
  args: string[]
): Promise<{ result: ExecResult } | { error: string }> {
  log(`> ${title}: ${commandLine(file, args)}`);
  try {
    const result = await exec(file, args);
    log(`  izlazni kod ${result.exitCode}`);
    if (result.stdout.trim()) log(`  stdout: ${result.stdout.trim()}`);
    log(`  stderr: ${result.stderr.trim() || '(prazno)'}`);
    return { result };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log('  izlazni kod nije dostupan');
    log(`  stderr: ${error}`);
    return { error };
  }
}

/** Runs steps in order; only a listed exit code counts as success. Stops at the first failure. */
export async function runSteps(
  steps: Step[],
  exec: Exec,
  log: (line: string) => void
): Promise<StepsResult> {
  for (const [index, step] of steps.entries()) {
    if (step.probe) {
      const p = step.probe;
      const probed = await logged(exec, log, `${step.label} (provera)`, p.file, p.args);
      if ('error' in probed) return { ok: false, index, label: step.label, stderr: probed.error };
      if (p.absentExitCodes.includes(probed.result.exitCode)) {
        log('  nema šta da se ukloni; korak je preskočen');
        continue;
      }
      if (!p.presentExitCodes.includes(probed.result.exitCode)) {
        return {
          ok: false,
          index,
          label: step.label,
          exitCode: probed.result.exitCode,
          stderr: probed.result.stderr,
        };
      }
    }
    const ran = await logged(exec, log, step.label, step.file, step.args);
    if ('error' in ran) return { ok: false, index, label: step.label, stderr: ran.error };
    const { result } = ran;
    if (!step.okExitCodes.includes(result.exitCode)) {
      return {
        ok: false,
        index,
        label: step.label,
        exitCode: result.exitCode,
        stderr: result.stderr,
      };
    }
    const reason = step.check?.(result);
    if (reason) {
      return { ok: false, index, label: step.label, stderr: result.stderr, reason };
    }
  }
  return { ok: true };
}

/** After `uninstall`, Windows may keep the service "marked for deletion" (1072) for a moment. */
async function waitForServiceGone(
  exec: Exec,
  log: (line: string) => void,
  sleep: (ms: number) => Promise<void>,
  attempts = 10
): Promise<boolean> {
  for (let i = 0; i < attempts; i += 1) {
    const q = await logged(exec, log, 'Provera da je stara usluga uklonjena', 'sc.exe', [
      'query',
      SERVICE_NAME,
    ]);
    // 1060: the service does not exist any more.
    if ('result' in q && q.result.exitCode === 1060) return true;
    if (i < attempts - 1) await sleep(1000);
  }
  return false;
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
  if (r.reason) return `Korak „${r.label}” nije uspeo: ${r.reason} Detalji su u ${logFile}.`;
  const code = r.exitCode === undefined ? 'nije pokrenuto' : `izlazni kod ${r.exitCode}`;
  return `Korak „${r.label}” nije uspeo (${code}). Detalji su u ${logFile}.`;
}

export interface ConfigureDependencies {
  exec?: Exec;
  waitForLive?: (url: string, timeoutMs: number) => Promise<boolean>;
  pointCurrentAt?: typeof pointCurrentAt;
  /** The Windows-only root check; a test on another OS passes its own so main() can run there. */
  rootProblem?: (root: string) => string | null;
  /** existsSync for the WinSW wrapper check; injected so tests stay hermetic. */
  fileExists?: (file: string) => boolean;
  /** Delay between "is the old service gone" polls; tests pass an instant one. */
  sleep?: (ms: number) => Promise<void>;
}

/** Null when `dir` is an absolute Windows path that is safe to treat as the install root. */
export function rootProblem(root: string): string | null {
  const norm = win.normalize(root).replace(/[\\/]+$/, '');
  if (!/^[A-Za-z]:[\\/]/.test(root))
    return `--root mora biti apsolutna putanja sa oznakom diska: „${root}”.`;
  if (root.split(/[\\/]/).includes('..')) return `--root ne sme da sadrži „..”: „${root}”.`;
  if (
    win.parse(norm).root.replace(/[\\/]+$/, '') === norm ||
    win.basename(norm).toLowerCase() !== 'gateway'
  ) {
    return `--root mora biti folder pod imenom Gateway (ne koren diska): „${root}”.`;
  }
  return null;
}

/**
 * Root, its parent and the folders the installer writes into must be real directories: a link
 * planted there by a lower-privileged user would send admin writes (log, ACL, .env) elsewhere.
 * `current` is deliberately not listed; it is our own junction.
 */
export function reparseProblem(root: string, lstat: typeof lstatSync = lstatSync): string | null {
  const dirs = [
    path.win32.dirname(root),
    root,
    ...['logs', 'installs', 'data'].map((n) => path.win32.join(root, n)),
  ];
  for (const dir of dirs) {
    let isLink = false;
    try {
      isLink = lstat(dir).isSymbolicLink(); // junctions report true too
    } catch {
      continue; // absent: created later, by us
    }
    if (isLink)
      return `Folder ${dir} je veza (junction ili symlink); instalacija se prekida iz bezbednosnih razloga.`;
  }
  return null;
}

function appProblem(app: string, fileExists: (file: string) => boolean): string | null {
  if (!/^[A-Za-z]:[\\/]/.test(app) || app.split(/[\\/]/).includes('..')) {
    return `--app mora biti apsolutna putanja sa oznakom diska: „${app}”.`;
  }
  const exe = serviceExe(app);
  return fileExists(exe) ? null : `Nedostaje program usluge: ${exe}.`;
}

/** Best-effort undo of a fresh install that failed after the service was registered. */
async function rollbackFreshInstall(
  app: string,
  root: string,
  exec: Exec,
  log: (line: string) => void
): Promise<void> {
  log('Poništavanje nove instalacije: uklanjanje usluge i pravila zaštitnog zida.');
  for (const step of uninstallSteps({ app, root })) {
    const r = await runSteps([step], exec, log);
    log(r.ok ? `  poništeno: ${step.label}` : `  NIJE poništeno: ${step.label}`);
  }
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
  // Before the log folder is created: a bad root must not leave anything behind.
  const badRoot = (dependencies.rootProblem ?? rootProblem)(root);
  if (badRoot) {
    process.stderr.write(`${badRoot}\n`);
    return 1;
  }
  const linked = reparseProblem(root);
  if (linked) {
    process.stderr.write(`${linked}\n`);
    return 1;
  }
  const logs = path.join(root, 'logs');
  mkdirSync(logs, { recursive: true });
  const logFile = path.join(logs, 'install.log');
  const errFile = path.join(logs, 'install-last-error.txt');
  rmSync(errFile, { force: true });
  const log = (line: string) =>
    appendFileSync(logFile, `[${new Date().toISOString()}] ${line}\n`, 'utf8');
  // Set once an upgrade has stopped the old service: from then on any failure leaves the machine
  // without a running gateway, and the owner must be told to run Setup again.
  let oldServiceStopped = false;
  const fail = (line: string): number => {
    const full = oldServiceStopped
      ? `${line} Stara usluga je već zaustavljena; pokrenite Setup ponovo da se gateway vrati.`
      : line;
    log(`GREŠKA: ${full}`);
    writeFileSync(errFile, `${full}\n`, 'utf8');
    return 1;
  };
  const exec = dependencies.exec ?? execFileExec;

  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        app: { type: 'string' },
        root: { type: 'string' },
        version: { type: 'string' },
        upgrade: { type: 'boolean' },
        uninstall: { type: 'boolean' },
        'central-admin-url': { type: 'string' },
      },
      strict: true,
    });
    log(`configure ${argv.join(' ')}`);
    const app = values.app;
    if (!app) return fail('Nedostaje putanja programa (--app).');
    const badApp = appProblem(app, dependencies.fileExists ?? existsSync);
    if (badApp) return fail(badApp);

    if (values.uninstall) {
      const r = await runSteps(uninstallSteps({ app, root }), exec, log);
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

    // Everything that can be checked without changing the machine is checked first.
    // The wizard always passes the address the owner confirmed (prefilled from .env on an upgrade),
    // so it replaces the .env value; a refused address stops here, before the machine changes.
    // Whether this is a production Setup is read from the defaults file the build wrote.
    const envPath = path.join(root, '.env');
    const existing = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
    const prepared = prepareInstallEnv(
      readFileSync(path.join(installDir, 'installer-defaults.json'), 'utf8'),
      values['central-admin-url'],
      existing,
      { root, version }
    );
    if (!prepared.ok) return fail(prepared.problem);
    const envText = prepared.envText;
    const upgrade = values.upgrade === true;

    // The ACL goes first so the secrets written below are never world-readable.
    let r = await runSteps(aclSteps({ root }), exec, log);
    if (!r.ok) return fail(failureLine(r, logFile));
    mkdirSync(path.join(root, 'data'), { recursive: true });

    if (upgrade) {
      // `current` and `.env` change only once the old service no longer runs from them.
      r = await runSteps(retireSteps({ app }), exec, log);
      if (r.ok || r.index >= 1) oldServiceStopped = true;
      if (!r.ok) return fail(failureLine(r, logFile));
      const sleep =
        dependencies.sleep ?? ((ms) => new Promise<void>((done) => setTimeout(done, ms)));
      if (!(await waitForServiceGone(exec, log, sleep))) {
        return fail(
          'Stara usluga je i dalje označena za brisanje. Zatvorite prozor Usluge (services.msc) i pokrenite Setup ponovo.'
        );
      }
    }

    await (dependencies.pointCurrentAt ?? pointCurrentAt)({ installsRoot: root }, version);
    log(`current -> ${installDir}`);

    await writeEnvAtomic(envPath, envText);
    log(`.env upisan: ${envPath}`);

    const xmlPath = path.join(app, 'service', `${SERVICE_NAME}.xml`);
    writeFileSync(xmlPath, renderWinswXml({ app, root }), 'utf8');
    log(`WinSW konfiguracija upisana: ${xmlPath}`);

    r = await runSteps(serviceSteps({ app }), exec, log);
    let failure: string | null = r.ok ? null : failureLine(r, logFile);
    if (r.ok) {
      const liveUrl = `http://127.0.0.1:${GATEWAY_PORT}/live`;
      if (!(await (dependencies.waitForLive ?? waitForLive)(liveUrl, 60_000))) {
        failure = `Usluga je pokrenuta, ali gateway se nije javio na ${liveUrl} za 60 sekundi. Detalji su u ${logs}.`;
      }
    }
    if (failure) {
      // A fresh install leaves nothing behind; an upgrade keeps what it has (there is no old
      // service to go back to) and `fail` tells the owner to run Setup again.
      if (!upgrade) await rollbackFreshInstall(app, root, exec, log);
      return fail(failure);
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
