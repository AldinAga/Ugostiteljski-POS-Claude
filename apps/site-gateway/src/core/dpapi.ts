/**
 * Windows DPAPI protection for the gateway's stored cloud credential.
 *
 * WHY: cloud-link.json used to hold the device credential in clear text. The threat is the file
 * being copied off the box (backup, disk image, support zip), so on Windows the value is
 * encrypted with the machine's DPAPI key. LocalMachine scope, not CurrentUser: production
 * gateways run as a LocalSystem service while the link may be made by whoever runs the setup, and
 * a CurrentUser blob would not open under the other account.
 *
 * The secret travels to PowerShell on stdin (base64, so encoding quirks cannot corrupt it), never
 * argv or env, where process listings would show it. Synchronous on purpose: this runs only at
 * link time and at startup. Off Windows (the Linux staging container) both functions are identity.
 */
import { execFileSync } from 'node:child_process';

export const DPAPI_PREFIX = 'dpapi:v1:';

const HEAD =
  'Add-Type -AssemblyName System.Security; ' +
  '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ';
const PROTECT_SCRIPT =
  HEAD +
  "[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect($b,$null,'LocalMachine'))";
const UNPROTECT_SCRIPT =
  HEAD +
  "[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,'LocalMachine'))";

function runPowerShell(script: string, stdin: string): string {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: stdin,
    encoding: 'utf8',
    windowsHide: true,
    // A hung PowerShell becomes the honest error below, not a frozen gateway.
    timeout: 15_000,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

/**
 * PowerShell's own reason: the first non-empty stderr line. err.message is the command line,
 * which is useless to an operator. The secret is on stdin, so stderr never carries it.
 */
function firstLine(err: unknown): string {
  const stderr = (err as { stderr?: unknown })?.stderr;
  const text =
    typeof stderr === 'string' ? stderr : Buffer.isBuffer(stderr) ? stderr.toString() : '';
  const line = text.split('\n').find((l) => l.trim() !== '');
  if (line) return line.trim().slice(0, 200);
  const code = (err as { code?: unknown })?.code;
  return typeof code === 'string' ? code : 'nepoznata greška';
}

export function protectSecret(plain: string): string {
  if (process.platform !== 'win32') return plain;
  try {
    const out = runPowerShell(PROTECT_SCRIPT, Buffer.from(plain, 'utf8').toString('base64'));
    if (!out) throw new Error('prazan odgovor');
    return `${DPAPI_PREFIX}${out}`;
  } catch (err) {
    // Never fall back to storing the plain value: that would fake the protection.
    throw new Error(`DPAPI nije uspeo da zaštiti kredencijal: ${firstLine(err)}`);
  }
}

export function unprotectSecret(stored: string): string {
  // Files written before DPAPI hold the plain value; they keep working until the next link.
  if (!stored.startsWith(DPAPI_PREFIX)) return stored;
  if (process.platform !== 'win32') {
    throw new Error(
      'DPAPI kredencijal se može otvoriti samo na Windows računaru na kome je zaštićen.'
    );
  }
  try {
    const out = runPowerShell(UNPROTECT_SCRIPT, stored.slice(DPAPI_PREFIX.length));
    if (!out) throw new Error('prazan odgovor');
    return Buffer.from(out, 'base64').toString('utf8');
  } catch (err) {
    throw new Error(
      'DPAPI ne može da otvori sačuvani kredencijal (drugi računar ili oštećen fajl); ' +
        `poveži gateway ponovo novim kodom. ${firstLine(err)}`
    );
  }
}
