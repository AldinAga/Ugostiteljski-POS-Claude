import { describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promises as fsPromises } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  aclSteps,
  checkAcl,
  checkAclSddl,
  execFileExec,
  isEntryScript,
  main,
  mergeEnv,
  prepareInstallEnv,
  renderWinswXml,
  reparseProblem,
  retireSteps,
  rootProblem,
  runSteps,
  serviceSteps,
  uninstallSteps,
  waitForLive,
  writeEnvAtomic,
  type ExecResult,
  type Step,
} from './configure.js';
import { parseFiscalProduction } from '../config/index.js';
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

  it('mergeEnv keeps the first of two PORT lines, rewrites it, and drops the duplicate', () => {
    const out = mergeEnv('PORT=1\nOWNER=x\nPORT=2\n', {}, PATHS);
    expect(out.match(/^PORT=/gm)).toEqual(['PORT=']);
    expect(out.split('\n').slice(0, 2)).toEqual(['PORT=13100', 'OWNER=x']);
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

describe('the mock-profile guard (FISCAL_PRODUCTION) follows the kind of Setup', () => {
  const defaults = (buildEnv: string) =>
    JSON.stringify({
      BUILD_ENV: buildEnv,
      CLOUD_API_URL: 'https://api.example.rs',
      CENTRAL_ADMIN_URL: 'https://admin.ald1n.com',
    });
  const prepare = (buildEnv: string, existing = '') => {
    const r = prepareInstallEnv(defaults(buildEnv), undefined, existing, PATHS);
    if (!r.ok) throw new Error(r.problem);
    return r.envText;
  };

  it('a production Setup writes FISCAL_PRODUCTION=1 on a fresh install, and the gateway reads it as the guard being on', () => {
    const out = prepare('production');
    expect(envValue(out, 'FISCAL_PRODUCTION')).toBe('1');
    expect(parseFiscalProduction(envValue(out, 'FISCAL_PRODUCTION'))).toBe(true);
  });

  it("a production upgrade puts it back over an owner's 0, an empty value or a typo, and keeps one copy", () => {
    for (const old of ['FISCAL_PRODUCTION=0', 'FISCAL_PRODUCTION=', 'FISCAL_PRODUCTION=yes']) {
      const out = prepare('production', `LOG_LEVEL=debug\r\n${old}\r\nOWNER_NOTE=keep\r\n`);
      expect(envValue(out, 'FISCAL_PRODUCTION'), old).toBe('1');
      expect(out.match(/FISCAL_PRODUCTION/g)).toHaveLength(1);
      expect(envValue(out, 'OWNER_NOTE')).toBe('keep');
    }
  });

  it('a staging (test) Setup does not write it and leaves the owner’s value alone, so a mock profile still works there', () => {
    expect(envValue(prepare('staging'), 'FISCAL_PRODUCTION')).toBeUndefined();
    expect(envValue(prepare('staging', 'FISCAL_PRODUCTION=0\n'), 'FISCAL_PRODUCTION')).toBe('0');
    expect(parseFiscalProduction(undefined)).toBe(false);
  });
});

describe('renderWinswXml', () => {
  it('renderWinswXml escapes a path with spaces and & and points at current\\dist\\boot.js', () => {
    const xml = renderWinswXml({ app: 'C:\\Program Files\\A & B', root: 'D:\\Gate <x> & y' });
    expect(xml).toContain(`<id>${SERVICE_NAME}</id>`);
    expect(xml).toContain('<executable>C:\\Program Files\\A &amp; B\\node\\node.exe</executable>');
    expect(xml).toContain(
      '<arguments>&quot;D:\\Gate &lt;x&gt; &amp; y\\current\\dist\\boot.js&quot;</arguments>'
    );
    expect(xml).toContain('<workingdirectory>D:\\Gate &lt;x&gt; &amp; y</workingdirectory>');
    expect(xml).toContain('<logpath>D:\\Gate &lt;x&gt; &amp; y\\logs</logpath>');
    expect(xml).toContain('<log mode="roll-by-size">');
    expect(xml).toContain('<stoptimeout>20 sec</stoptimeout>');
    expect(xml).not.toMatch(/& [^a]/);
  });
});

describe('service steps', () => {
  const svc = `${APP}\\service\\${SERVICE_NAME}.exe`;

  it('serviceSteps: firewall rule is exactly TCP 13100, private profile, inbound', () => {
    const steps = serviceSteps({ app: APP });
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
      'remoteip=LocalSubnet',
      `program=${APP}\\node\\node.exe`,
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
    // Exit 1 is not accepted any more: netsh also uses it for "access denied".
    expect(delRule.okExitCodes).toEqual([0]);
    expect(delRule.probe).toMatchObject({
      args: ['advfirewall', 'firewall', 'show', 'rule', `name=${FIREWALL_RULE_NAME}`],
      presentExitCodes: [0],
      absentExitCodes: [1],
    });
    expect(steps.indexOf(delRule)).toBeLessThan(steps.indexOf(addRule));
  });

  it('serviceSteps: service runs as NT AUTHORITY\\LocalService with auto start and three restart actions', () => {
    const steps = serviceSteps({ app: APP });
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
    expect(steps.map((s) => [s.file, s.args[0]])).toEqual([
      [svc, 'install'],
      ['sc.exe', 'config'],
      ['sc.exe', 'failure'],
      ['sc.exe', 'failureflag'],
      ['netsh', 'advfirewall'],
      ['netsh', 'advfirewall'],
      [svc, 'start'],
    ]);
    for (const s of steps) expect(s.label).toMatch(/\S/);
  });

  it('aclSteps: take ownership, apply the three grants, then list the folder to verify them', () => {
    const [owner, ...steps] = aclSteps({ root: ROOT });
    expect(owner!.args).toEqual([ROOT, '/setowner', '*S-1-5-32-544']);
    expect(owner!.okExitCodes).toEqual([0]);
    expect(steps[0]!.args).toEqual([
      ROOT,
      '/inheritance:r',
      '/grant:r',
      '*S-1-5-18:(OI)(CI)F',
      '*S-1-5-32-544:(OI)(CI)F',
      '*S-1-5-19:(OI)(CI)M',
    ]);
    expect(steps[1]!.args).toEqual([ROOT]);
    expect(steps[1]!.check).toBeTypeOf('function');
    expect(steps[2]!.args.slice(0, 2)).toEqual([ROOT, '/save']);
    expect(steps[2]!.check).toBeTypeOf('function');
  });

  it('retireSteps stop and uninstall the old service; uninstallSteps delete the rule by name', () => {
    expect(retireSteps({ app: APP }).map((s) => [s.file, s.args])).toEqual([
      [svc, ['stop']],
      [svc, ['uninstall']],
    ]);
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
    const args = stepBy(serviceSteps({ app: APP }), 'sc.exe', 'config').args;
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

/** What `icacls <root>` prints for the given principals (first entry shares the path's line). */
function icaclsListing(root: string, principals: string[]): string {
  return (
    principals
      .map((p, i) =>
        i === 0 ? `${root} ${p}:(OI)(CI)(F)` : `${' '.repeat(root.length + 1)}${p}:(OI)(CI)(F)`
      )
      .join('\n') + '\n\nSuccessfully processed 1 files; Failed processing 0 files\n'
  );
}
const GOOD_PRINCIPALS = [
  'NT AUTHORITY\\SYSTEM',
  'BUILTIN\\Administrators',
  'NT AUTHORITY\\LOCAL SERVICE',
];

describe('checkAcl', () => {
  it('accepts exactly SYSTEM, Administrators and LocalService, even under a path containing "Users"', () => {
    expect(checkAcl(ROOT, icaclsListing(ROOT, GOOD_PRINCIPALS))).toBeNull();
    const userRoot = 'C:\\Users\\Ana\\Gateway';
    expect(checkAcl(userRoot, icaclsListing(userRoot, GOOD_PRINCIPALS))).toBeNull();
  });

  it('accepts the listing Windows 11 really prints, where Administrators appears on two lines', () => {
    // Captured from Windows Sandbox (Windows 11 Enterprise) after the grant step: the folder-only
    // ACE (F) and the inheriting ACE (OI)(CI)(F) are separate lines for the same principal.
    const real = [
      `${ROOT} BUILTIN\\Administrators:(F)`,
      '                                        NT AUTHORITY\\LOCAL SERVICE:(OI)(CI)(M)',
      '                                        BUILTIN\\Administrators:(OI)(CI)(F)',
      '                                        NT AUTHORITY\\SYSTEM:(OI)(CI)(F)',
      '',
      'Successfully processed 1 files; Failed processing 0 files',
    ].join('\r\n');
    expect(checkAcl(ROOT, real)).toBeNull();
  });

  it('rejects a fourth entry, a Users group and an empty listing with a Serbian reason', () => {
    for (const principals of [
      [...GOOD_PRINCIPALS, 'BUILTIN\\Users'],
      [...GOOD_PRINCIPALS.slice(0, 2), 'BUILTIN\\Users'],
      [...GOOD_PRINCIPALS.slice(0, 2), 'Everyone'],
      [],
    ]) {
      const reason = checkAcl(ROOT, icaclsListing(ROOT, principals));
      expect(reason, principals.join('|')).toContain('nisu ograničena');
    }
  });
});

/** What `icacls <root> /save <file>` writes: the path line, then the DACL with SIDs. */
const sddl = (...trustees: string[]) =>
  `${ROOT}\r\nD:PAI${trustees.map((t) => `(A;OICI;FA;;;${t})`).join('')}\r\n`;

describe('checkAclSddl', () => {
  it('accepts SYSTEM, Administrators and LocalService by alias or SID, whatever the Windows language', () => {
    expect(checkAclSddl(ROOT, sddl('SY', 'BA', 'LS'))).toBeNull();
    expect(checkAclSddl(ROOT, sddl('S-1-5-18', 'S-1-5-32-544', 'S-1-5-19'))).toBeNull();
    // Real file from Windows 11: a path with "D:" and parentheses before the DACL line.
    expect(
      checkAclSddl(
        'D:\\Program Files (x86)\\G',
        `D:\\Program Files (x86)\\G\r\n${sddl('SY', 'BA', 'LS').split('\r\n')[1]}`
      )
    ).toBeNull();
  });

  it('rejects a localized open group that no name list knows (Svi, Jeder, Benutzer) by its SID', () => {
    // "Svi" / "Jeder" never appear in the SDDL: only the well-known SID does.
    for (const open of [
      'WD',
      'S-1-1-0',
      'BU',
      'S-1-5-32-545',
      'AU',
      'S-1-5-11',
      'S-1-5-21-1-2-3-1001',
    ]) {
      expect(checkAclSddl(ROOT, sddl('SY', 'BA', 'LS', open)), open).toContain('nisu ograničena');
      expect(checkAclSddl(ROOT, sddl('SY', 'BA', open)), open).toContain('nisu ograničena');
    }
  });

  it('rejects a missing principal, an empty DACL and a file without a DACL', () => {
    expect(checkAclSddl(ROOT, sddl('SY', 'BA'))).toContain('nisu ograničena');
    expect(checkAclSddl(ROOT, sddl())).toContain('nisu ograničena');
    expect(checkAclSddl(ROOT, `${ROOT}\r\n`)).toContain('nisu ograničena');
  });

  it('a localized listing with an open group at the count of three is caught by the SID step', async () => {
    // Serbian-style names defeat the English deny list, so checkAcl alone passes ...
    const localized = icaclsListing(ROOT, [
      'NT AUTHORITY\\SYSTEM',
      'BUILTIN\\Administratori',
      'Svi',
    ]);
    expect(checkAcl(ROOT, localized)).toBeNull();
    // ... and the SID step is what refuses the folder.
    expect(checkAclSddl(ROOT, sddl('SY', 'BA', 'WD'))).toContain('nisu ograničena');
  });
});

describe('checkAclSddl owner', () => {
  const withOwner = (o: string) =>
    `${ROOT}\r\nO:${o}\r\n${sddl('SY', 'BA', 'LS').split('\r\n')[1]}\r\n`;
  it('accepts SYSTEM/Administrators as owner and rejects any other when /save carries one', () => {
    for (const o of ['BA', 'SY', 'S-1-5-32-544'])
      expect(checkAclSddl(ROOT, withOwner(o)), o).toBeNull();
    for (const o of ['LS', 'BU', 'S-1-5-21-1-2-3-1001', 'WD']) {
      expect(checkAclSddl(ROOT, withOwner(o)), o).toContain('Vlasnik');
    }
  });
});

describe('reparseProblem', () => {
  const link = (names: string[]) =>
    ((p: string) => {
      if (names.some((n) => p.endsWith(n))) return { isSymbolicLink: () => true };
      if (p.endsWith('data')) throw new Error('ENOENT');
      return { isSymbolicLink: () => false };
    }) as never;
  it('refuses a linked root, parent, logs or installs; allows absent folders', () => {
    expect(reparseProblem(ROOT, link([]))).toBeNull();
    for (const n of ['Gateway', 'logs', 'installs', 'UgostiteljskiPOS']) {
      expect(reparseProblem(ROOT, link([n])), n).toContain('veza');
    }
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
      index: 1,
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

describe('runSteps firewall delete', () => {
  const del = serviceSteps({ app: APP }).find((s) => s.args.includes('delete'))!;
  const run = async (probeExit: number, deleteExit: number) => {
    const calls: string[] = [];
    const result = await runSteps(
      [del],
      async (_file, args) => {
        calls.push(args[2]!);
        return { exitCode: args[2] === 'show' ? probeExit : deleteExit, stdout: '', stderr: '' };
      },
      () => {}
    );
    return { result, calls };
  };

  it('a rule that exists and cannot be deleted (access denied) is a failure', async () => {
    const { result, calls } = await run(0, 1);
    expect(calls).toEqual(['show', 'delete']);
    expect(result).toMatchObject({ ok: false, exitCode: 1 });
  });

  it('a rule that does not exist is skipped without running the delete', async () => {
    const { result, calls } = await run(1, 1);
    expect(calls).toEqual(['show']);
    expect(result).toEqual({ ok: true });
  });

  it('a rule that exists and is deleted is a success; an unexpected probe exit is a failure', async () => {
    expect((await run(0, 0)).result).toEqual({ ok: true });
    expect((await run(5, 0)).result).toMatchObject({ ok: false, exitCode: 5 });
  });
});

describe('rootProblem', () => {
  it('accepts a Gateway folder and rejects drive roots, relative paths and other names', () => {
    expect(rootProblem(ROOT)).toBeNull();
    expect(rootProblem('D:\\Gateway\\')).toBeNull();
    for (const bad of [
      'C:\\',
      'C:',
      'C:\\ProgramData',
      'Gateway',
      '\\ProgramData\\Gateway',
      '\\\\server\\share\\Gateway',
      'C:\\ProgramData\\..\\Gateway',
    ]) {
      expect(rootProblem(bad), bad).toEqual(expect.any(String));
    }
  });
});

// main() on every OS (CI is Linux): the root check is swapped for one that accepts a temp folder,
// and the run is stopped by a failing exec, so only the wiring in front of the first machine
// change is exercised: the wizard's address reaches prepareInstallEnv and a refusal stops main().
describe('main: the Centralni Admin address from --central-admin-url', () => {
  async function run(buildEnv: 'production' | 'staging', typed: string) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cfg-addr-'));
    const root = path.join(dir, 'Gateway');
    await fs.mkdir(path.join(root, 'installs', '1.4.0'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'installs', '1.4.0', 'installer-defaults.json'),
      JSON.stringify({ BUILD_ENV: buildEnv })
    );
    const calls: string[] = [];
    const code = await main(
      ['--app', 'C:\\app', '--root', root, '--version', '1.4.0', '--central-admin-url', typed],
      {
        rootProblem: () => null,
        fileExists: () => true,
        exec: async (file) => {
          calls.push(file);
          return { exitCode: 1, stdout: '', stderr: '' };
        },
      }
    );
    const err = await fs.readFile(path.join(root, 'logs', 'install-last-error.txt'), 'utf8');
    await fs.rm(dir, { recursive: true, force: true });
    return { code, calls, err };
  }

  it('a refused address ends main() with 1 before any machine change', async () => {
    const r = await run('production', 'https://nas.local');
    expect(r.code).toBe(1);
    expect(r.calls).toEqual([]);
    expect(r.err).toContain('Adresa Centralnog Admina');
  });

  it('control: an accepted address goes on to the machine steps', async () => {
    const r = await run('production', 'https://admin.ald1n.com');
    expect(r.calls.length).toBeGreaterThan(0);
    expect(r.err).not.toContain('Adresa Centralnog Admina');
  });
});

// main() drives real Windows-style paths; the installer itself only ever runs on Windows. The
// platform-independent address logic (checkCentralAdminUrl, prepareInstallEnv, mergeEnv overrides) is covered on every OS
// in installer/central-admin-url.test.mjs; only the end-to-end CLI wiring is Windows-only here.
describe.skipIf(process.platform !== 'win32')('CLI', () => {
  interface Env {
    dir: string;
    root: string;
    app: string;
    envPath: string;
  }
  type Call = { file: string; args: string[] };
  const VERSION = '1.4.0';

  async function setup(buildEnv: 'production' | 'staging' = 'staging'): Promise<Env> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cfg-cli-'));
    const root = path.join(dir, 'Gateway');
    const app = path.join(dir, 'app');
    await fs.mkdir(path.join(root, 'installs', VERSION), { recursive: true });
    await fs.mkdir(path.join(app, 'service'), { recursive: true });
    await fs.writeFile(path.join(app, 'service', `${SERVICE_NAME}.exe`), '');
    await fs.writeFile(
      path.join(root, 'installs', VERSION, 'installer-defaults.json'),
      JSON.stringify({ BUILD_ENV: buildEnv, CLOUD_API_URL: 'https://api.example.rs' })
    );
    return { dir, root, app, envPath: path.join(root, '.env') };
  }

  /** Every command succeeds, the old service is already gone and no firewall rule exists. */
  function scripted(
    env: Env,
    calls: Call[],
    override: (file: string, args: string[]) => Partial<ExecResult> | undefined = () => undefined
  ) {
    return async (file: string, args: string[]): Promise<ExecResult> => {
      calls.push({ file, args });
      const base: ExecResult = { exitCode: 0, stdout: '', stderr: '' };
      if (file === 'icacls' && args[1] === '/save') {
        // Real icacls writes UTF-16LE; so does the fake, so the reader's decoding is exercised.
        const text = override(file, args)?.stdout ?? sddl('SY', 'BA', 'LS');
        await fs.writeFile(args[2]!, Buffer.from(text, 'utf16le'));
      }
      if (file === 'icacls' && args.length === 1) {
        base.stdout = icaclsListing(env.root, GOOD_PRINCIPALS);
      }
      if (file === 'sc.exe' && args[0] === 'query') base.exitCode = 1060;
      if (file === 'netsh' && args[2] === 'show') base.exitCode = 1;
      return { ...base, ...override(file, args) };
    };
  }

  const label = (c: Call): string => {
    if (c.file === 'icacls') {
      if (c.args[1] === '/save') return 'icacls sids';
      if (c.args[1] === '/setowner') return 'icacls owner';
      return c.args.length > 1 ? 'icacls apply' : 'icacls verify';
    }
    if (c.file === 'sc.exe') return `sc ${c.args[0]}`;
    if (c.file === 'netsh') return `netsh ${c.args[2]}`;
    return `svc ${c.args[0]}`;
  };

  const FRESH_INSTALL = [
    'icacls owner',
    'icacls apply',
    'icacls verify',
    'icacls sids',
    'svc install',
    'sc config',
    'sc failure',
    'sc failureflag',
    'netsh show',
    'netsh add',
    'svc start',
  ];

  it('refuses a root whose logs folder is a junction, touching nothing', async () => {
    const env = await setup();
    const elsewhere = path.join(env.dir, 'elsewhere');
    await fs.mkdir(elsewhere);
    await fs.symlink(elsewhere, path.join(env.root, 'logs'), 'junction');
    const calls: Call[] = [];
    const code = await main(['--app', env.app, '--root', env.root, '--version', VERSION], {
      exec: scripted(env, calls),
      waitForLive: async () => true,
    });
    expect(code).toBe(1);
    expect(calls).toEqual([]);
    expect(await fs.readdir(elsewhere)).toEqual([]);
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('installs: .env, WinSW xml and the current link exist, and the ACL is applied before .env is written', async () => {
    const env = await setup();
    const calls: Call[] = [];
    const exec = scripted(env, calls);
    const envAtAcl: boolean[] = [];
    const code = await main(['--app', env.app, '--root', env.root, '--version', VERSION], {
      exec: async (file, args) => {
        if (file === 'icacls' && args[1] === '/inheritance:r')
          envAtAcl.push(existsSync(env.envPath));
        return exec(file, args);
      },
      waitForLive: async () => true,
    });

    expect(code).toBe(0);
    expect(envAtAcl).toEqual([false]);
    expect(calls.map(label)).toEqual(FRESH_INSTALL);
    const envText = await fs.readFile(env.envPath, 'utf8');
    expect(envText).toContain('PORT=13100');
    expect(envText).toContain(`UPDATE_CURRENT_VERSION=${VERSION}`);
    expect(envText).toContain('CLOUD_API_URL=https://api.example.rs');
    const xml = await fs.readFile(path.join(env.app, 'service', `${SERVICE_NAME}.xml`), 'utf8');
    expect(xml).toContain(`<id>${SERVICE_NAME}</id>`);
    const current = path.join(env.root, 'current');
    expect((await fs.lstat(current)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(current)).toBe(
      await fs.realpath(path.join(env.root, 'installs', VERSION))
    );
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('central admin address: the wizard value replaces the baked default on a fresh install', async () => {
    const env = await setup('production');
    const code = await main(
      [
        ...['--app', env.app, '--root', env.root, '--version', VERSION],
        ...['--central-admin-url', 'https://Admin.ald1n.com./'],
      ],
      { exec: scripted(env, []), waitForLive: async () => true }
    );
    expect(code).toBe(0);
    const envText = await fs.readFile(env.envPath, 'utf8');
    expect(envValue(envText, 'CENTRAL_ADMIN_URL')).toBe('https://admin.ald1n.com');
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('central admin address: an upgrade replaces the value in .env with the confirmed one', async () => {
    const env = await setup('production');
    await fs.writeFile(env.envPath, 'CENTRAL_ADMIN_URL=https://owner.example.rs\n');
    const code = await main(
      [
        ...['--app', env.app, '--root', env.root, '--version', VERSION, '--upgrade'],
        ...['--central-admin-url', 'https://admin.ald1n.com'],
      ],
      { exec: scripted(env, []), waitForLive: async () => true, sleep: async () => {} }
    );
    expect(code).toBe(0);
    const envText = await fs.readFile(env.envPath, 'utf8');
    expect(envValue(envText, 'CENTRAL_ADMIN_URL')).toBe('https://admin.ald1n.com');
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('central admin address: a staging address in a production Setup stops before the machine changes', async () => {
    const env = await setup('production');
    const calls: Call[] = [];
    const code = await main(
      [
        ...['--app', env.app, '--root', env.root, '--version', VERSION],
        ...['--central-admin-url', 'https://admin.stg.ald1n.com'],
      ],
      { exec: scripted(env, calls), waitForLive: async () => true }
    );
    expect(code).toBe(1);
    expect(calls).toEqual([]);
    expect(existsSync(env.envPath)).toBe(false);
    expect(
      await fs.readFile(path.join(env.root, 'logs', 'install-last-error.txt'), 'utf8')
    ).toMatch(/Centralnog Admina.*staging/);
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('central admin address: http is refused by a production Setup (the mode comes from installer-defaults.json), accepted by a staging one', async () => {
    const production = await setup('production');
    const refusedCalls: Call[] = [];
    const refused = await main(
      [
        ...['--app', production.app, '--root', production.root, '--version', VERSION],
        ...['--central-admin-url', 'http://admin.ald1n.com'],
      ],
      { exec: scripted(production, refusedCalls), waitForLive: async () => true }
    );
    expect(refused).toBe(1);
    expect(refusedCalls).toEqual([]);
    await fs.rm(production.dir, { recursive: true, force: true });

    const staging = await setup('staging');
    const accepted = await main(
      [
        ...['--app', staging.app, '--root', staging.root, '--version', VERSION],
        ...['--central-admin-url', 'http://admin.ald1n.com'],
      ],
      { exec: scripted(staging, []), waitForLive: async () => true }
    );
    expect(accepted).toBe(0);
    await fs.rm(staging.dir, { recursive: true, force: true });
  });

  it('a defaults file without BUILD_ENV stops the install before the machine changes', async () => {
    const env = await setup();
    await fs.writeFile(
      path.join(env.root, 'installs', VERSION, 'installer-defaults.json'),
      JSON.stringify({ CLOUD_API_URL: 'https://api.example.rs' })
    );
    const calls: Call[] = [];
    const code = await main(['--app', env.app, '--root', env.root, '--version', VERSION], {
      exec: scripted(env, calls),
      waitForLive: async () => true,
    });
    expect(code).toBe(1);
    expect(calls).toEqual([]);
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('a localized open group (three entries, names no list knows) is refused by the SID check', async () => {
    const env = await setup();
    const calls: Call[] = [];
    const code = await main(['--app', env.app, '--root', env.root, '--version', VERSION], {
      exec: scripted(env, calls, (file, args) =>
        file === 'icacls' && args.length === 1
          ? {
              stdout: icaclsListing(env.root, [
                'NT AUTHORITY\\SYSTEM',
                'BUILTIN\\Administratori',
                'Svi',
              ]),
            }
          : file === 'icacls' && args[1] === '/save'
            ? { stdout: sddl('SY', 'BA', 'WD') }
            : undefined
      ),
      pointCurrentAt: async () => {
        throw new Error('current must not be touched');
      },
    });
    expect(code).toBe(1);
    expect(calls.map(label)).toEqual([
      'icacls owner',
      'icacls apply',
      'icacls verify',
      'icacls sids',
    ]);
    expect(existsSync(env.envPath)).toBe(false);
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('upgrade: a WinSW xml from the old version (main.js) is replaced by boot.js before the service is re-registered', async () => {
    const env = await setup();
    const xmlPath = path.join(env.app, 'service', `${SERVICE_NAME}.xml`);
    await fs.writeFile(xmlPath, '<arguments>"old\\current\\dist\\main.js"</arguments>');
    const calls: Call[] = [];
    const exec = scripted(env, calls);
    let xmlAtInstall = '';
    const code = await main(
      ['--app', env.app, '--root', env.root, '--version', VERSION, '--upgrade'],
      {
        exec: async (file, args) => {
          if (label({ file, args }) === 'svc install')
            xmlAtInstall = await fs.readFile(xmlPath, 'utf8');
          return exec(file, args);
        },
        sleep: async () => {},
        waitForLive: async () => true,
      }
    );
    expect(code).toBe(0);
    expect(xmlAtInstall).toContain('boot.js');
    expect(xmlAtInstall).not.toContain('main.js');
    // Stop, uninstall, install, start: the running service is replaced, not left on the old xml.
    expect(calls.map(label)).toEqual(
      expect.arrayContaining(['svc stop', 'svc uninstall', 'svc install', 'svc start'])
    );
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('a failed ACL check stops before .env, the current link and any service exist', async () => {
    const env = await setup();
    const calls: Call[] = [];
    const code = await main(['--app', env.app, '--root', env.root, '--version', VERSION], {
      exec: scripted(env, calls, (file, args) =>
        file === 'icacls' && args.length === 1
          ? { stdout: icaclsListing(env.root, [...GOOD_PRINCIPALS, 'BUILTIN\\Users']) }
          : undefined
      ),
      pointCurrentAt: async () => {
        throw new Error('current must not be touched');
      },
    });
    expect(code).toBe(1);
    expect(calls.map(label)).toEqual(['icacls owner', 'icacls apply', 'icacls verify']);
    expect(existsSync(env.envPath)).toBe(false);
    const errorLine = await fs.readFile(
      path.join(env.root, 'logs', 'install-last-error.txt'),
      'utf8'
    );
    expect(errorLine).toContain('nisu ograničena');
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('a fresh install that fails after the service was registered rolls the service and rule back', async () => {
    const env = await setup();
    const calls: Call[] = [];
    const code = await main(['--app', env.app, '--root', env.root, '--version', VERSION], {
      exec: scripted(env, calls, (file, args) => {
        if (file === 'sc.exe' && args[0] === 'config') {
          return { exitCode: 5, stderr: 'Access is denied.' };
        }
        // The rule exists by the time the rollback looks for it.
        return file === 'netsh' && args[2] === 'show' ? { exitCode: 0 } : undefined;
      }),
      waitForLive: async () => true,
    });

    expect(code).toBe(1);
    expect(calls.map(label)).toEqual([
      'icacls owner',
      'icacls apply',
      'icacls verify',
      'icacls sids',
      'svc install',
      'sc config',
      'svc stop',
      'svc uninstall',
      'netsh show',
      'netsh delete',
    ]);
    const errorLine = await fs.readFile(
      path.join(env.root, 'logs', 'install-last-error.txt'),
      'utf8'
    );
    // The original failure is what the owner sees; the rollback never replaces it.
    expect(errorLine).toMatch(/^Korak „.+” nije uspeo \(izlazni kod 5\)\./);
    expect(errorLine).not.toContain('Stara usluga');
    const log = await fs.readFile(path.join(env.root, 'logs', 'install.log'), 'utf8');
    expect(log).toContain('poništeno: Uklanjanje usluge');
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('a fresh install whose gateway never answers /live is rolled back too', async () => {
    const env = await setup();
    const calls: Call[] = [];
    const code = await main(['--app', env.app, '--root', env.root, '--version', VERSION], {
      exec: scripted(env, calls),
      waitForLive: async () => false,
    });
    expect(code).toBe(1);
    expect(calls.map(label)).toEqual([...FRESH_INSTALL, 'svc stop', 'svc uninstall', 'netsh show']);
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('upgrade: retires the old service before current and .env change, and does not roll back', async () => {
    const env = await setup();
    await fs.writeFile(env.envPath, 'UPDATE_CURRENT_VERSION=1.3.0\r\n');
    const calls: Call[] = [];
    const exec = scripted(env, calls);
    const queries: number[] = [];
    const sleeps: number[] = [];
    const seen: Record<string, string> = {};
    const code = await main(
      ['--app', env.app, '--root', env.root, '--version', VERSION, '--upgrade'],
      {
        exec: async (file, args) => {
          const step = label({ file, args });
          if (step === 'svc stop' || step === 'svc install') {
            seen[step] = await fs.readFile(env.envPath, 'utf8');
          }
          const result = await exec(file, args);
          if (step === 'sc query') {
            queries.push(1);
            // The first two polls still see the service (marked for deletion).
            if (queries.length <= 2) return { ...result, exitCode: 0, stdout: 'STATE : 1' };
          }
          return result;
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        waitForLive: async () => true,
      }
    );

    expect(code).toBe(0);
    expect(calls.map(label)).toEqual([
      'icacls owner',
      'icacls apply',
      'icacls verify',
      'icacls sids',
      'svc stop',
      'svc uninstall',
      ...Array<string>(3).fill('sc query'),
      ...FRESH_INSTALL.slice(4),
    ]);
    expect(sleeps).toHaveLength(2);
    expect(seen['svc stop']).toContain('UPDATE_CURRENT_VERSION=1.3.0');
    expect(seen['svc install']).toContain(`UPDATE_CURRENT_VERSION=${VERSION}`);
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('upgrade: a service that never leaves the "marked for deletion" state fails before current changes', async () => {
    const env = await setup();
    const calls: Call[] = [];
    const code = await main(
      ['--app', env.app, '--root', env.root, '--version', VERSION, '--upgrade'],
      {
        exec: scripted(env, calls, (file, args) =>
          file === 'sc.exe' && args[0] === 'query' ? { exitCode: 0 } : undefined
        ),
        sleep: async () => {},
        pointCurrentAt: async () => {
          throw new Error('current must not be touched');
        },
      }
    );
    expect(code).toBe(1);
    expect(calls.filter((c) => label(c) === 'sc query')).toHaveLength(10);
    expect(existsSync(env.envPath)).toBe(false);
    const errorLine = await fs.readFile(
      path.join(env.root, 'logs', 'install-last-error.txt'),
      'utf8'
    );
    expect(errorLine).toContain('označena za brisanje');
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('upgrade: a failure after the old service was stopped is kept, not rolled back, and says so', async () => {
    const env = await setup();
    const calls: Call[] = [];
    const code = await main(
      ['--app', env.app, '--root', env.root, '--version', VERSION, '--upgrade'],
      {
        exec: scripted(env, calls, (file, args) =>
          file === 'sc.exe' && args[0] === 'config' ? { exitCode: 5 } : undefined
        ),
      }
    );
    expect(code).toBe(1);
    expect(calls.map(label).slice(-2)).toEqual(['svc install', 'sc config']);
    expect(calls.filter((c) => label(c) === 'svc uninstall')).toHaveLength(1);
    const errorLine = await fs.readFile(
      path.join(env.root, 'logs', 'install-last-error.txt'),
      'utf8'
    );
    expect(errorLine).toContain('Stara usluga je već zaustavljena; pokrenite Setup ponovo');
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('--uninstall stops and removes the service and deletes the rule that exists', async () => {
    const env = await setup();
    const calls: Call[] = [];
    const code = await main(['--uninstall', '--app', env.app, '--root', env.root], {
      exec: scripted(env, calls, (file, args) =>
        file === 'netsh' && args[2] === 'show' ? { exitCode: 0 } : undefined
      ),
    });
    expect(code).toBe(0);
    expect(calls.map(label)).toEqual(['svc stop', 'svc uninstall', 'netsh show', 'netsh delete']);
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('--uninstall reports a rule that exists but cannot be deleted', async () => {
    const env = await setup();
    const code = await main(['--uninstall', '--app', env.app, '--root', env.root], {
      exec: scripted(env, [], (file, args) =>
        file === 'netsh' ? { exitCode: args[2] === 'show' ? 0 : 1 } : undefined
      ),
    });
    expect(code).toBe(1);
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it.each([['..\\x'], [''], ['1.0/..']])('rejects --version %j before any change', async (bad) => {
    const env = await setup();
    const calls: Call[] = [];
    const code = await main(['--app', env.app, '--root', env.root, '--version', bad], {
      exec: scripted(env, calls),
    });
    expect(code).toBe(1);
    expect(calls).toEqual([]);
    expect(existsSync(env.envPath)).toBe(false);
    expect(existsSync(path.join(env.root, 'data'))).toBe(false);
    const errorLine = await fs.readFile(
      path.join(env.root, 'logs', 'install-last-error.txt'),
      'utf8'
    );
    expect(errorLine).toContain('Neispravna verzija');
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('rejects a --root that is not a Gateway folder without creating anything', async () => {
    const env = await setup();
    const wrongRoot = path.join(env.dir, 'Other');
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const code = await main(['--app', env.app, '--root', wrongRoot, '--version', VERSION], {
      exec: scripted(env, []),
    }).finally(() => stderr.mockRestore());
    expect(code).toBe(1);
    expect(written.join('')).toContain('Gateway');
    expect(existsSync(wrongRoot)).toBe(false);
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('rejects an --app without the WinSW wrapper before any change', async () => {
    const env = await setup();
    const calls: Call[] = [];
    const code = await main(['--app', env.app, '--root', env.root, '--version', VERSION], {
      exec: scripted(env, calls),
      fileExists: () => false,
    });
    expect(code).toBe(1);
    expect(calls).toEqual([]);
    const errorLine = await fs.readFile(
      path.join(env.root, 'logs', 'install-last-error.txt'),
      'utf8'
    );
    expect(errorLine).toContain('Nedostaje program usluge');
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('rejects a relative --app', async () => {
    const env = await setup();
    const code = await main(['--app', 'app', '--root', env.root, '--version', VERSION], {
      exec: scripted(env, []),
      fileExists: () => true,
    });
    expect(code).toBe(1);
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('uses the injected exec and logs command, exit code and stderr for the failing step', async () => {
    const env = await setup();
    const calls: Call[] = [];
    const code = await main(['--app', env.app, '--root', env.root, '--version', VERSION], {
      exec: scripted(env, calls, (file) =>
        file === 'sc.exe' ? { exitCode: 5, stderr: 'Access is denied.' } : undefined
      ),
      waitForLive: async () => {
        throw new Error('live wait must not run after a failed step');
      },
    });

    expect(code).toBe(1);
    const log = await fs.readFile(path.join(env.root, 'logs', 'install.log'), 'utf8');
    expect(log).toContain('sc.exe config');
    expect(log).toContain('izlazni kod 5');
    expect(log).toContain('stderr: Access is denied.');
    const errorLine = await fs.readFile(
      path.join(env.root, 'logs', 'install-last-error.txt'),
      'utf8'
    );
    expect(errorLine).toMatch(/^Korak „.+” nije uspeo \(izlazni kod 5\)\.[^\r\n]+\r?\n$/);
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('treats a /live timeout as a logged failure', async () => {
    const env = await setup();
    const code = await main(['--app', env.app, '--root', env.root, '--version', VERSION], {
      exec: scripted(env, []),
      waitForLive: async (url, timeoutMs) => {
        expect(url).toBe('http://127.0.0.1:13100/live');
        expect(timeoutMs).toBe(60_000);
        return false;
      },
    });

    expect(code).toBe(1);
    const errorLine = await fs.readFile(
      path.join(env.root, 'logs', 'install-last-error.txt'),
      'utf8'
    );
    expect(errorLine).toContain('gateway se nije javio');
    expect(errorLine.trim().split(/\r?\n/)).toHaveLength(1);
    await fs.rm(env.dir, { recursive: true, force: true });
  });

  it('logs an argument parsing exception when --root identifies the log folder', async () => {
    const env = await setup();
    const code = await main(['--root', env.root, '--unknown-option']);
    expect(code).toBe(1);
    const errorLine = await fs.readFile(
      path.join(env.root, 'logs', 'install-last-error.txt'),
      'utf8'
    );
    expect(errorLine).toContain('Podešavanje nije uspelo');
    expect(errorLine).toContain('Unknown option');
    await fs.rm(env.dir, { recursive: true, force: true });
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

  it('env write is fsynced before rename, under a unique temp name', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cfg-sync-'));
    const envPath = path.join(dir, '.env');
    const synced: string[] = [];
    const open = fsPromises.open.bind(fsPromises);
    const spy = vi
      .spyOn(fsPromises, 'open')
      .mockImplementation(async (...a: Parameters<typeof open>) => {
        const h = await open(...a);
        const sync = h.sync.bind(h);
        h.sync = async () => {
          synced.push(String(a[0]));
          await sync();
        };
        return h;
      });
    const froms: string[] = [];
    const rename = async (from: string, to: string) => {
      expect(synced).toContain(from);
      froms.push(from);
      await fs.rename(from, to);
    };
    try {
      await writeEnvAtomic(envPath, 'A=1\n', { rename });
      await writeEnvAtomic(envPath, 'A=2\n', { rename });
    } finally {
      spy.mockRestore();
    }
    expect(froms[0]).not.toBe(froms[1]);
    expect(froms[0]).not.toBe(`${envPath}.tmp`);
    expect(await fs.readFile(envPath, 'utf8')).toBe('A=2\n');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('replaces a dangling current (its version folder was deleted)', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cfg-dangle-'));
    await fs.mkdir(path.join(root, 'installs', '1.2.0'), { recursive: true });
    await fs.mkdir(path.join(root, 'installs', '1.4.0'), { recursive: true });
    await pointCurrentAt({ installsRoot: root }, '1.2.0');
    await fs.rm(path.join(root, 'installs', '1.2.0'), { recursive: true });

    await pointCurrentAt({ installsRoot: root }, '1.4.0');

    expect(await fs.realpath(path.join(root, 'current'))).toBe(
      await fs.realpath(path.join(root, 'installs', '1.4.0'))
    );
    expect(await fs.readdir(root)).toEqual(['current', 'installs']);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('puts the previous current back when the swap fails halfway', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cfg-swap-'));
    await fs.mkdir(path.join(root, 'installs', '1.3.0'), { recursive: true });
    await fs.mkdir(path.join(root, 'installs', '1.4.0'), { recursive: true });
    await pointCurrentAt({ installsRoot: root }, '1.3.0');

    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('EPERM rename'));
    try {
      await expect(pointCurrentAt({ installsRoot: root }, '1.4.0')).rejects.toThrow('EPERM rename');
    } finally {
      rename.mockRestore();
    }

    expect(await fs.realpath(path.join(root, 'current'))).toBe(
      await fs.realpath(path.join(root, 'installs', '1.3.0'))
    );
    // No half-built link is left next to it.
    expect(await fs.readdir(root)).toEqual(['current', 'installs']);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('keeps the old current when the new link cannot be created', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cfg-keep-'));
    await fs.mkdir(path.join(root, 'installs', '1.3.0'), { recursive: true });
    await pointCurrentAt({ installsRoot: root }, '1.3.0');

    const symlink = vi.spyOn(fs, 'symlink').mockRejectedValueOnce(new Error('EPERM symlink'));
    try {
      await expect(pointCurrentAt({ installsRoot: root }, '1.4.0')).rejects.toThrow(
        'EPERM symlink'
      );
    } finally {
      symlink.mockRestore();
    }

    expect(await fs.realpath(path.join(root, 'current'))).toBe(
      await fs.realpath(path.join(root, 'installs', '1.3.0'))
    );
    await fs.rm(root, { recursive: true, force: true });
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
