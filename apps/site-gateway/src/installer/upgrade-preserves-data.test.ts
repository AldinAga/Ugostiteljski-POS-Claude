/**
 * Upgrade and uninstall must leave the owner's data alone: the gateway database, `.env` (with the
 * pinned root key set), cloud-link.json and the key/pin files under the data folder.
 *
 * Real temp folder, a real SQLite file, the real configure `main()`; only the Windows commands
 * (icacls, sc, netsh, WinSW) are faked, because they cannot run here. What this cannot show is what
 * Inno Setup itself does on a real upgrade; installer/gateway-data-safety.test.mjs reads gateway.iss
 * for that and the Windows Sandbox checklist in the README covers the rest.
 */
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { main, type Exec, type ExecResult } from './configure.js';
import { SERVICE_NAME } from './constants.js';

const VERSION = '1.5.0';
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
// Values are derived from readable seeds, never real secrets.
const OWNER_PIN = b64('owner-pin-seed');
const BUILD_PIN = b64('build-default-pin-seed');
const OWNER_ENV = [
  'CLOUD_API_URL=https://owner-api.example.rs',
  `CENTRAL_ADMIN_ROOT_KEYSET=${OWNER_PIN}`,
  'CENTRAL_ADMIN_URL=https://admin.ald1n.com',
  'OWNER_NOTE=keep # this',
  'LOG_LEVEL=debug',
  '',
].join('\r\n');

interface Rig {
  dir: string;
  root: string;
  app: string;
  data: string;
}

async function rig(): Promise<Rig> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'upg-data-'));
  const root = path.join(dir, 'Gateway');
  const app = path.join(dir, 'app');
  const data = path.join(root, 'data');
  await fs.mkdir(path.join(root, 'installs', VERSION), { recursive: true });
  await fs.mkdir(path.join(root, 'logs'), { recursive: true });
  await fs.mkdir(path.join(data, 'keys'), { recursive: true });
  await fs.mkdir(path.join(app, 'service'), { recursive: true });
  await fs.writeFile(path.join(app, 'service', `${SERVICE_NAME}.exe`), '');
  await fs.writeFile(
    path.join(root, 'installs', VERSION, 'installer-defaults.json'),
    JSON.stringify({
      BUILD_ENV: 'staging',
      CLOUD_API_URL: 'https://build-api.example.rs',
      CENTRAL_ADMIN_ROOT_KEYSET: BUILD_PIN,
    })
  );
  // The previous installation: a real database, cloud link, key and pin material, the owner's .env.
  const db = new Database(path.join(data, 'site-gateway.db'));
  db.exec('CREATE TABLE orders (id INTEGER PRIMARY KEY, note TEXT)');
  db.prepare('INSERT INTO orders (note) VALUES (?)').run('open bill, table 7');
  db.close();
  await fs.writeFile(path.join(data, 'cloud-link.json'), '{"seed":"cloud-link-seed"}');
  await fs.writeFile(path.join(data, 'keys', 'device-key.bin'), Buffer.from('device-key-seed'));
  await fs.writeFile(path.join(data, 'keys', 'staff.pin'), 'pin-seed-4711');
  await fs.writeFile(path.join(root, '.env'), OWNER_ENV);
  return { dir, root, app, data };
}

/** Path -> sha256 + size + mtime for every file under dir; a rewrite changes at least one of them. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (d: string): Promise<void> => {
    for (const entry of await fs.readdir(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isSymbolicLink()) continue; // the `current` junction points at installs\<version>
      if (entry.isDirectory()) await walk(full);
      else {
        const [bytes, stat] = await Promise.all([fs.readFile(full), fs.stat(full)]);
        out[path.relative(dir, full)] =
          `${createHash('sha256').update(bytes).digest('hex')}:${bytes.length}:${stat.mtimeMs}`;
      }
    }
  };
  await walk(dir);
  return out;
}

function fakeExec(rg: Rig, calls: string[]): Exec {
  return async (file, args): Promise<ExecResult> => {
    calls.push(`${path.basename(file)} ${args.join(' ')}`);
    const res: ExecResult = { exitCode: 0, stdout: '', stderr: '' };
    if (file === 'icacls' && args[1] === '/save') {
      const text = `${rg.root}\r\nD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LS)\r\n`;
      await fs.writeFile(args[2]!, Buffer.from(text, 'utf16le'));
    }
    if (file === 'icacls' && args.length === 1) {
      res.stdout =
        `${rg.root} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n` +
        '  BUILTIN\\Administrators:(OI)(CI)(F)\n  NT AUTHORITY\\LOCAL SERVICE:(OI)(CI)(M)\n';
    }
    if (file === 'sc.exe' && args[0] === 'query') res.exitCode = 1060;
    if (file === 'netsh' && args[2] === 'show') res.exitCode = 1;
    return res;
  };
}

const upgradeArgs = (rg: Rig) => [
  ...['--app', rg.app, '--root', rg.root, '--version', VERSION, '--upgrade'],
];

describe.skipIf(process.platform !== 'win32')('upgrade and uninstall keep the owner data', () => {
  it('an upgrade leaves the database, cloud link, keys and pins byte-identical and keeps the owner .env values', async () => {
    const rg = await rig();
    try {
      const before = await snapshot(rg.data);
      // Control against a vacuous pass: the snapshot really holds the files written above.
      expect(Object.keys(before).sort()).toEqual([
        'cloud-link.json',
        'keys\\device-key.bin',
        'keys\\staff.pin',
        'site-gateway.db',
      ]);

      const code = await main(upgradeArgs(rg), {
        exec: fakeExec(rg, []),
        waitForLive: async () => true,
        sleep: async () => {},
      });
      expect(code).toBe(0);

      expect(await snapshot(rg.data)).toEqual(before);
      const db = new Database(path.join(rg.data, 'site-gateway.db'), { readonly: true });
      expect(db.prepare('SELECT note FROM orders').all()).toEqual([{ note: 'open bill, table 7' }]);
      db.close();

      const env = await fs.readFile(path.join(rg.root, '.env'), 'utf8');
      // The pin and the owner's values win over the build's defaults; nothing is regenerated.
      expect(env).toContain(`CENTRAL_ADMIN_ROOT_KEYSET=${OWNER_PIN}`);
      expect(env).not.toContain(BUILD_PIN);
      expect(env).toContain('CLOUD_API_URL=https://owner-api.example.rs');
      expect(env).toContain('OWNER_NOTE=keep # this');
      expect(env).toContain('LOG_LEVEL=debug');
      expect(env).toContain(`UPDATE_CURRENT_VERSION=${VERSION}`);

      // A second upgrade changes nothing at all: no secret or key is minted per run.
      const envAfterFirst = env;
      expect(
        await main(upgradeArgs(rg), {
          exec: fakeExec(rg, []),
          waitForLive: async () => true,
          sleep: async () => {},
        })
      ).toBe(0);
      expect(await fs.readFile(path.join(rg.root, '.env'), 'utf8')).toBe(envAfterFirst);
      expect(await snapshot(rg.data)).toEqual(before);
    } finally {
      await fs.rm(rg.dir, { recursive: true, force: true });
    }
  });

  it('an upgrade that fails after the old service stopped still leaves the data untouched', async () => {
    const rg = await rig();
    try {
      const before = await snapshot(rg.data);
      const envBefore = await fs.readFile(path.join(rg.root, '.env'), 'utf8');
      const code = await main(upgradeArgs(rg), {
        exec: fakeExec(rg, []),
        waitForLive: async () => false,
        sleep: async () => {},
      });
      expect(code).toBe(1);
      expect(await snapshot(rg.data)).toEqual(before);
      const envAfter = await fs.readFile(path.join(rg.root, '.env'), 'utf8');
      expect(envAfter).toContain(`CENTRAL_ADMIN_ROOT_KEYSET=${OWNER_PIN}`);
      expect(envAfter).toContain('OWNER_NOTE=keep # this');
      expect(envBefore).toContain(OWNER_PIN);
    } finally {
      await fs.rm(rg.dir, { recursive: true, force: true });
    }
  });

  it('an upgrade stopped before the old service is touched (the ACL step fails) leaves the old service, .env and data as they were', async () => {
    const rg = await rig();
    try {
      const before = await snapshot(rg.data);
      const envBefore = await fs.readFile(path.join(rg.root, '.env'), 'utf8');
      const calls: string[] = [];
      const exec = fakeExec(rg, calls);
      const code = await main(upgradeArgs(rg), {
        exec: async (file, args) =>
          file === 'icacls' && args[1] === '/inheritance:r'
            ? (calls.push('icacls /inheritance:r (refused)'),
              { exitCode: 5, stdout: '', stderr: 'Access is denied.' })
            : exec(file, args),
        waitForLive: async () => true,
        sleep: async () => {},
      });
      expect(code).toBe(1);
      // The running gateway was never stopped or unregistered, and nothing it reads was rewritten.
      expect(calls.filter((c) => /Gateway\.exe (stop|uninstall|install)/.test(c))).toEqual([]);
      expect(calls.filter((c) => /^sc\.exe (stop|delete|config|start)/.test(c))).toEqual([]);
      expect(await fs.readFile(path.join(rg.root, '.env'), 'utf8')).toBe(envBefore);
      expect(await snapshot(rg.data)).toEqual(before);
      expect(existsSync(path.join(rg.root, 'current'))).toBe(false);
      const marker = await fs.readFile(
        path.join(rg.root, 'logs', 'install-last-error.txt'),
        'utf8'
      );
      expect(marker).not.toMatch(/Stara usluga je već zaustavljena/);
    } finally {
      await fs.rm(rg.dir, { recursive: true, force: true });
    }
  });

  it('an upgrade that dies after the old service stopped tells the owner to run Setup again, and that second run brings the gateway back with the data and .env intact', async () => {
    const rg = await rig();
    try {
      const before = await snapshot(rg.data);
      const first = await main(upgradeArgs(rg), {
        exec: fakeExec(rg, []),
        waitForLive: async () => false, // the new gateway never answers: the machine has no running gateway
        sleep: async () => {},
      });
      expect(first).toBe(1);
      const marker = await fs.readFile(
        path.join(rg.root, 'logs', 'install-last-error.txt'),
        'utf8'
      );
      expect(marker).toMatch(/Stara usluga je već zaustavljena; pokrenite Setup ponovo/);
      expect(await snapshot(rg.data)).toEqual(before);

      const calls: string[] = [];
      const second = await main(upgradeArgs(rg), {
        exec: fakeExec(rg, calls),
        waitForLive: async () => true,
        sleep: async () => {},
      });
      expect(second).toBe(0);
      // The service was registered and started again, and the marker of the failure is gone.
      expect(calls.some((c) => /Gateway\.exe install/.test(c))).toBe(true);
      expect(calls.some((c) => /Gateway\.exe start|sc\.exe start/.test(c))).toBe(true);
      expect(existsSync(path.join(rg.root, 'logs', 'install-last-error.txt'))).toBe(false);
      expect(await snapshot(rg.data)).toEqual(before);
      const env = await fs.readFile(path.join(rg.root, '.env'), 'utf8');
      expect(env).toContain(`CENTRAL_ADMIN_ROOT_KEYSET=${OWNER_PIN}`);
      expect(env).toContain('OWNER_NOTE=keep # this');
    } finally {
      await fs.rm(rg.dir, { recursive: true, force: true });
    }
  });

  it('a failed fresh install over leftover data rolls back the service only, never the data', async () => {
    const rg = await rig();
    try {
      const before = await snapshot(rg.data);
      const code = await main(['--app', rg.app, '--root', rg.root, '--version', VERSION], {
        exec: fakeExec(rg, []),
        waitForLive: async () => false,
      });
      expect(code).toBe(1);
      expect(await snapshot(rg.data)).toEqual(before);
      expect(existsSync(path.join(rg.root, '.env'))).toBe(true);
    } finally {
      await fs.rm(rg.dir, { recursive: true, force: true });
    }
  });

  it('uninstall (what a silent uninstall runs) removes the service and touches no data, .env or log', async () => {
    const rg = await rig();
    try {
      const code0 = await main(upgradeArgs(rg), {
        exec: fakeExec(rg, []),
        waitForLive: async () => true,
        sleep: async () => {},
      });
      expect(code0).toBe(0);
      const beforeAll = await snapshot(rg.root);
      const calls: string[] = [];
      const code = await main(['--uninstall', '--app', rg.app, '--root', rg.root], {
        exec: fakeExec(rg, calls),
      });
      expect(code).toBe(0);
      // Only the service and the firewall rule are addressed.
      expect(calls.length).toBeGreaterThanOrEqual(3);
      for (const c of calls) expect(c).toMatch(/^(sc\.exe|netsh|.*Gateway\.exe)/i);
      const afterAll = await snapshot(rg.root);
      // Everything that was there is still there and unchanged, except the log this very run appends to.
      for (const [file, stamp] of Object.entries(beforeAll)) {
        if (file === path.join('logs', 'install.log')) continue;
        expect(afterAll[file], file).toBe(stamp);
      }
      expect(Object.keys(afterAll)).toEqual(expect.arrayContaining(Object.keys(beforeAll)));
    } finally {
      await fs.rm(rg.dir, { recursive: true, force: true });
    }
  });
});
