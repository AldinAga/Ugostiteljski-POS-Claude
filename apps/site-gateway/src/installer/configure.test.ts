import { describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  execFileExec,
  installSteps,
  isEntryScript,
  main,
  mergeEnv,
  renderWinswXml,
  runSteps,
  uninstallSteps,
  waitForLive,
  writeEnvAtomic,
  type ExecResult,
  type Step,
} from './configure.js';
import { FIREWALL_RULE_NAME, SERVICE_NAME } from './constants.js';
import { pointCurrentAt } from '../update/update-installer.js';

const ROOT = 'C:\\ProgramData\\UgostiteljskiPOS\\Gateway';
const APP = 'C:\\Program Files\\UgostiteljskiPOS Gateway';
const PATHS = { root: ROOT, version: '1.4.0' };

/** Parses the way dotenv would for the simple lines the installer writes. */
function envValue(text: string, key: string): string | undefined {
  const line = text.split(/\r?\n/).find((l) => l.startsWith(`${key}=`));
  return line?.slice(key.length + 1);
}

function stepBy(steps: Step[], file: string, firstArg: string): Step {
  const s = steps.find((x) => x.file.endsWith(file) && x.args[0] === firstArg);
  if (!s) throw new Error(`no ${file} ${firstArg} step`);
  return s;
}

describe('mergeEnv', () => {
  it('mergeEnv on an empty file writes every installer-owned key with PORT=13100', () => {
    const out = mergeEnv(
      '',
      { CLOUD_API_URL: 'https://api.example.rs', CENTRAL_ADMIN_URL: 'https://admin.example.rs' },
      PATHS
    );
    expect(envValue(out, 'NODE_ENV')).toBe('production');
    expect(envValue(out, 'PORT')).toBe('13100');
    expect(envValue(out, 'HOST')).toBe('0.0.0.0');
    expect(envValue(out, 'DATA_DIR')).toBe(`${ROOT}\\data`);
    expect(envValue(out, 'POS_WEB_DIST')).toBe(`${ROOT}\\current\\web\\pos`);
    expect(envValue(out, 'KDS_WEB_DIST')).toBe(`${ROOT}\\current\\web\\kds`);
    expect(envValue(out, 'UPDATE_INSTALLS_ROOT')).toBe(ROOT);
    expect(envValue(out, 'UPDATE_CURRENT_VERSION')).toBe('1.4.0');
    expect(envValue(out, 'CLOUD_API_URL')).toBe('https://api.example.rs');
    expect(envValue(out, 'CENTRAL_ADMIN_URL')).toBe('https://admin.example.rs');
    expect(envValue(out, 'LOG_LEVEL')).toBe('info');
    expect(out).not.toContain('CENTRAL_ADMIN_ALLOW_INSECURE');
  });

  it("mergeEnv keeps the owner's CLOUD_API_URL and unknown lines on upgrade but refreshes UPDATE_CURRENT_VERSION", () => {
    const existing = [
      '# vlasnik: ne dirati',
      'CLOUD_API_URL=https://owner.example.rs/api?a=b=c',
      'GATEWAY_ADMIN_TOKEN="ab#cd=ef"',
      "SECRET='x # y'",
      '',
      'UPDATE_CURRENT_VERSION=1.3.0',
      'PORT=3100',
      'LOG_LEVEL=debug',
    ].join('\r\n');
    const out = mergeEnv(existing, { CLOUD_API_URL: 'https://default.example.rs' }, PATHS);
    const lines = out.split('\r\n');
    // Owner lines verbatim, in order, CRLF preserved.
    expect(lines.slice(0, 5)).toEqual([
      '# vlasnik: ne dirati',
      'CLOUD_API_URL=https://owner.example.rs/api?a=b=c',
      'GATEWAY_ADMIN_TOKEN="ab#cd=ef"',
      "SECRET='x # y'",
      '',
    ]);
    // Installer-owned keys rewritten in place.
    expect(lines[5]).toBe('UPDATE_CURRENT_VERSION=1.4.0');
    expect(lines[6]).toBe('PORT=13100');
    // Set-if-absent: the owner's choice stands.
    expect(lines[7]).toBe('LOG_LEVEL=debug');
    expect(out).not.toContain('default.example.rs');
    expect(out.match(/^PORT=/gm)).toHaveLength(1);
  });

  it('mergeEnv writes the root keyset as one base64 line', () => {
    const keyset = JSON.stringify({ keys: [{ kid: 'k1', x: 'abc' }] }, null, 2);
    const out = mergeEnv('', { CENTRAL_ADMIN_ROOT_KEYSET: keyset }, PATHS);
    const lines = out.split('\n').filter((l) => l.startsWith('CENTRAL_ADMIN_ROOT_KEYSET='));
    expect(lines).toHaveLength(1);
    const value = lines[0]!.slice('CENTRAL_ADMIN_ROOT_KEYSET='.length);
    expect(value).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(JSON.parse(Buffer.from(value, 'base64').toString('utf8'))).toEqual(JSON.parse(keyset));
  });

  it('mergeEnv throws when defaults carry CENTRAL_ADMIN_ALLOW_INSECURE', () => {
    expect(() => mergeEnv('', { CENTRAL_ADMIN_ALLOW_INSECURE: '1' }, PATHS)).toThrow(
      /CENTRAL_ADMIN_ALLOW_INSECURE/
    );
  });

  it('mergeEnv quotes a value dotenv would otherwise cut at #', () => {
    const out = mergeEnv('', {}, { root: 'C:\\Data #1', version: '1.4.0' });
    expect(envValue(out, 'UPDATE_INSTALLS_ROOT')).toBe("'C:\\Data #1'");
  });
});

describe('renderWinswXml', () => {
  it('renderWinswXml escapes a path with spaces and & and points at current\\dist\\main.js', () => {
    const xml = renderWinswXml({ app: 'C:\\Program Files\\A & B', root: 'D:\\Gate <x> & y' });
    expect(xml).toContain(`<id>${SERVICE_NAME}</id>`);
    expect(xml).toContain('<executable>C:\\Program Files\\A &amp; B\\node\\node.exe</executable>');
    expect(xml).toContain(
      '<arguments>&quot;D:\\Gate &lt;x&gt; &amp; y\\current\\dist\\main.js&quot;</arguments>'
    );
    expect(xml).toContain('<workingdirectory>D:\\Gate &lt;x&gt; &amp; y</workingdirectory>');
    expect(xml).toContain('<logpath>D:\\Gate &lt;x&gt; &amp; y\\logs</logpath>');
    expect(xml).toContain('<log mode="roll-by-size">');
    expect(xml).toContain('<stoptimeout>20 sec</stoptimeout>');
    expect(xml).not.toMatch(/& [^a]/);
  });
});

describe('installSteps / uninstallSteps', () => {
  const svc = `${APP}\\service\\${SERVICE_NAME}.exe`;

  it('installSteps: firewall rule is exactly TCP 13100, private profile, inbound', () => {
    const steps = installSteps({ app: APP, root: ROOT, upgrade: false });
    const addRule = steps.find((s) => s.file === 'netsh' && s.args.includes('add'))!;
    expect(addRule.args).toEqual([
      'advfirewall',
      'firewall',
      'add',
      'rule',
      `name=${FIREWALL_RULE_NAME}`,
      'dir=in',
      'action=allow',
      'protocol=TCP',
      'localport=13100',
      'profile=private',
    ]);
    expect(addRule.okExitCodes).toEqual([0]);
    const delRule = steps.find((s) => s.file === 'netsh' && s.args.includes('delete'))!;
    expect(delRule.args).toEqual([
      'advfirewall',
      'firewall',
      'delete',
      'rule',
      `name=${FIREWALL_RULE_NAME}`,
    ]);
    expect(delRule.okExitCodes).toEqual([0, 1]);
    expect(steps.indexOf(delRule)).toBeLessThan(steps.indexOf(addRule));
  });

  it('installSteps: service runs as NT AUTHORITY\\LocalService with auto start and three restart actions', () => {
    const steps = installSteps({ app: APP, root: ROOT, upgrade: false });
    expect(stepBy(steps, 'sc.exe', 'config').args).toEqual([
      'config',
      SERVICE_NAME,
      'start=',
      'auto',
      'obj=',
      'NT AUTHORITY\\LocalService',
      'password=',
      '',
    ]);
    expect(stepBy(steps, 'sc.exe', 'failure').args).toEqual([
      'failure',
      SERVICE_NAME,
      'reset=',
      '86400',
      'actions=',
      'restart/5000/restart/10000/restart/60000',
    ]);
    expect(stepBy(steps, 'sc.exe', 'failureflag').args).toEqual(['failureflag', SERVICE_NAME, '1']);
    expect(stepBy(steps, 'icacls', ROOT).args).toEqual([
      ROOT,
      '/inheritance:r',
      '/grant:r',
      '*S-1-5-18:(OI)(CI)F',
      '*S-1-5-32-544:(OI)(CI)F',
      '*S-1-5-19:(OI)(CI)M',
    ]);
    expect(steps.map((s) => [s.file, s.args[0]])).toEqual([
      [svc, 'install'],
      ['sc.exe', 'config'],
      ['sc.exe', 'failure'],
      ['sc.exe', 'failureflag'],
      ['netsh', 'advfirewall'],
      ['netsh', 'advfirewall'],
      ['icacls', ROOT],
      [svc, 'start'],
    ]);
    for (const s of steps) expect(s.label).toMatch(/\S/);
  });

  it('installSteps: upgrade stops and uninstalls the old service first', () => {
    const steps = installSteps({ app: APP, root: ROOT, upgrade: true });
    expect(steps.slice(0, 3).map((s) => [s.file, s.args])).toEqual([
      [svc, ['stop']],
      [svc, ['uninstall']],
      [svc, ['install']],
    ]);
    expect(steps[0]!.okExitCodes).toContain(0);
    expect(installSteps({ app: APP, root: ROOT, upgrade: false })[0]!.args).toEqual(['install']);
  });

  it('uninstallSteps delete the rule by the same name', () => {
    const steps = uninstallSteps({ app: APP, root: ROOT });
    expect(steps.map((s) => [s.file, s.args])).toEqual([
      [svc, ['stop']],
      [svc, ['uninstall']],
      ['netsh', ['advfirewall', 'firewall', 'delete', 'rule', `name=${FIREWALL_RULE_NAME}`]],
    ]);
  });

  it('the sc.exe argv survives Windows command-line quoting token for token', async () => {
    // execFile, no shell: what the child parses must be what we passed, including the empty
    // password token and the backslash in the account name.
    const args = stepBy(
      installSteps({ app: APP, root: ROOT, upgrade: false }),
      'sc.exe',
      'config'
    ).args;
    const echoed = await new Promise<string>((resolve, reject) =>
      execFile(
        process.execPath,
        ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...args],
        (err, stdout) => (err ? reject(err) : resolve(stdout))
      )
    );
    expect(JSON.parse(echoed)).toEqual(args);
  });
});

describe('runSteps', () => {
  const ok = (stdout = ''): ExecResult => ({ exitCode: 0, stdout, stderr: '' });

  it('runSteps stops at the first failing step and returns its Serbian label and stderr', async () => {
    const steps: Step[] = [
      { label: 'Prvi korak', file: 'a.exe', args: ['1'], okExitCodes: [0] },
      { label: 'Otvaranje porta u zaštitnom zidu', file: 'b.exe', args: ['2'], okExitCodes: [0] },
      { label: 'Treći korak', file: 'c.exe', args: ['3'], okExitCodes: [0] },
    ];
    const ran: string[] = [];
    const logged: string[] = [];
    const result = await runSteps(
      steps,
      async (file) => {
        ran.push(file);
        return file === 'b.exe' ? { exitCode: 5, stdout: '', stderr: 'Access is denied.' } : ok();
      },
      (line) => logged.push(line)
    );
    expect(ran).toEqual(['a.exe', 'b.exe']);
    expect(result).toEqual({
      ok: false,
      label: 'Otvaranje porta u zaštitnom zidu',
      exitCode: 5,
      stderr: 'Access is denied.',
    });
    expect(logged.join('\n')).toContain('b.exe 2');
    expect(logged.join('\n')).toContain('Access is denied.');
  });

  it('runSteps accepts only the listed exit codes and treats a spawn error as a failure', async () => {
    const step: Step = { label: 'Brisanje pravila', file: 'netsh', args: [], okExitCodes: [0, 1] };
    expect(
      await runSteps(
        [step],
        async () => ({ ...ok(), exitCode: 1 }),
        () => {}
      )
    ).toEqual({
      ok: true,
    });
    expect(
      await runSteps(
        [step],
        async () => ({ ...ok(), exitCode: 2 }),
        () => {}
      )
    ).toMatchObject({ ok: false, exitCode: 2 });
    expect(
      await runSteps(
        [step],
        async () => {
          throw new Error('spawn netsh ENOENT');
        },
        () => {}
      )
    ).toMatchObject({ ok: false, label: 'Brisanje pravila', stderr: 'spawn netsh ENOENT' });
  });
});

describe('CLI', () => {
  it('uses the injected exec and logs command, exit code and stderr for the failing step', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cfg-cli-'));
    const root = path.join(dir, 'root');
    const app = path.join(dir, 'app');
    const version = '1.4.0';
    await fs.mkdir(path.join(root, 'installs', version), { recursive: true });
    await fs.mkdir(path.join(app, 'service'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'installs', version, 'installer-defaults.json'),
      JSON.stringify({ CLOUD_API_URL: 'https://api.example.rs' })
    );

    const calls: Array<{ file: string; args: string[] }> = [];
    const code = await main(['--app', app, '--root', root, '--version', version], {
      exec: async (file, args) => {
        calls.push({ file, args });
        return file === 'sc.exe'
          ? { exitCode: 5, stdout: '', stderr: 'Access is denied.' }
          : { exitCode: 0, stdout: '', stderr: '' };
      },
      waitForLive: async () => {
        throw new Error('live wait must not run after a failed step');
      },
    });

    expect(code).toBe(1);
    expect(calls.map(({ file }) => path.basename(file))).toEqual([`${SERVICE_NAME}.exe`, 'sc.exe']);
    const log = await fs.readFile(path.join(root, 'logs', 'install.log'), 'utf8');
    expect(log).toContain('sc.exe config');
    expect(log).toContain('izlazni kod 5');
    expect(log).toContain('stderr: Access is denied.');
    const errorLine = await fs.readFile(path.join(root, 'logs', 'install-last-error.txt'), 'utf8');
    expect(errorLine).toMatch(/^Korak „.+” nije uspeo \(izlazni kod 5\)\.[^\r\n]+\r?\n$/);

    await fs.rm(dir, { recursive: true, force: true });
  });

  it('treats a /live timeout as a logged failure', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cfg-live-'));
    const root = path.join(dir, 'root');
    const app = path.join(dir, 'app');
    const version = '1.4.0';
    await fs.mkdir(path.join(root, 'installs', version), { recursive: true });
    await fs.mkdir(path.join(app, 'service'), { recursive: true });
    await fs.writeFile(path.join(root, 'installs', version, 'installer-defaults.json'), '{}');

    const code = await main(['--app', app, '--root', root, '--version', version], {
      exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      waitForLive: async (url, timeoutMs) => {
        expect(url).toBe('http://127.0.0.1:13100/live');
        expect(timeoutMs).toBe(60_000);
        return false;
      },
    });

    expect(code).toBe(1);
    const errorLine = await fs.readFile(path.join(root, 'logs', 'install-last-error.txt'), 'utf8');
    expect(errorLine).toContain('gateway se nije javio');
    expect(errorLine.trim().split(/\r?\n/)).toHaveLength(1);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('logs an argument parsing exception when --root identifies the log folder', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cfg-args-'));
    const code = await main(['--root', root, '--unknown-option']);
    expect(code).toBe(1);
    const errorLine = await fs.readFile(path.join(root, 'logs', 'install-last-error.txt'), 'utf8');
    expect(errorLine).toContain('Podešavanje nije uspelo');
    expect(errorLine).toContain('Unknown option');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('execFileExec passes argv without a shell', async () => {
    const args = ['one two', 'x&y', '', 'NT AUTHORITY\\LocalService'];
    const result = await execFileExec(process.execPath, [
      '-e',
      'process.stdout.write(JSON.stringify(process.argv.slice(1)))',
      ...args,
    ]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(args);
  });

  it('recognizes the entry script through a directory junction', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cfg-entry-'));
    const sourceDir = path.dirname(fileURLToPath(import.meta.url));
    const link = path.join(dir, 'installer-link');
    await fs.symlink(sourceDir, link, process.platform === 'win32' ? 'junction' : 'dir');
    const entry = path.join(link, 'configure.test.ts');
    expect(
      isEntryScript(entry, pathToFileURL(path.join(sourceDir, 'configure.test.ts')).href)
    ).toBe(true);
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe('waitForLive', () => {
  it('reports a timeout as false, never as success', async () => {
    const fetchImpl = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    expect(await waitForLive('http://127.0.0.1:1/live', 50, fetchImpl, 10)).toBe(false);
  });
});

describe('filesystem steps (real temp dir)', () => {
  it('env write failure leaves the existing .env byte-identical', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cfg-env-'));
    const envPath = path.join(dir, '.env');
    const original = Buffer.from('CLOUD_API_URL=https://owner.example.rs\r\n# č ć\r\n', 'utf8');
    await fs.writeFile(envPath, original);
    await expect(
      writeEnvAtomic(envPath, 'PORT=13100\n', {
        rename: async () => {
          throw new Error('EPERM rename');
        },
      })
    ).rejects.toThrow('EPERM rename');
    expect(Buffer.compare(await fs.readFile(envPath), original)).toBe(0);
    expect(await fs.readdir(dir)).toEqual(['.env']);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('points current at installs/<version> as a junction', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cfg-cur-'));
    await fs.mkdir(path.join(root, 'installs', '1.3.0'), { recursive: true });
    await fs.mkdir(path.join(root, 'installs', '1.4.0'), { recursive: true });
    await fs.writeFile(path.join(root, 'installs', '1.3.0', 'keep.txt'), 'x');

    await pointCurrentAt({ installsRoot: root }, '1.3.0');
    await pointCurrentAt({ installsRoot: root }, '1.4.0');

    const current = path.join(root, 'current');
    expect((await fs.lstat(current)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(current)).toBe(
      await fs.realpath(path.join(root, 'installs', '1.4.0'))
    );
    // Replacing the link must not recurse into the old version.
    expect(await fs.readFile(path.join(root, 'installs', '1.3.0', 'keep.txt'), 'utf8')).toBe('x');
    await fs.rm(current);
    await fs.rm(root, { recursive: true, force: true });
  });
});
