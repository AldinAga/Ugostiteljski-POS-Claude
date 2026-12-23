// Static check that gateway.iss can only replace PROGRAM files on an upgrade and never removes the
// owner's data (site-gateway.db, .env, cloud-link.json, logs) without an explicit, default-NO answer.
// It reads the script as text: it does NOT run Inno Setup. What only a real upgrade in Windows
// Sandbox can show is listed in the PR notes and in the gateway README checklist.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const bytes = fs.readFileSync(path.join(HERE, 'gateway.iss'));
const raw = bytes.subarray(bytes[0] === 0xef ? 3 : 0).toString('utf8');

/** Section name -> its non-comment, non-blank lines. */
function sections(text) {
  const out = new Map();
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const head = /^\[(\w+)\]\s*$/.exec(line);
    if (head) {
      current = head[1];
      out.set(current, []);
    } else if (current && line.trim() !== '' && !line.trim().startsWith(';')) {
      out.get(current).push(line);
    }
  }
  return out;
}

const SECTIONS = sections(raw);
const FILES = SECTIONS.get('Files').map((line) => ({
  line,
  source: /Source:\s*"([^"]+)"/.exec(line)?.[1],
  destDir: /DestDir:\s*"([^"]+)"/.exec(line)?.[1],
  flags: (/Flags:\s*([^;]+)/.exec(line)?.[1] ?? '').trim().split(/\s+/),
}));

// Pascal code: [Code] without // comments (string literals here never contain //).
const CODE = SECTIONS.get('Code')
  .map((l) => l.replace(/^\s*\/\/.*$/, ''))
  .join('\n');
const squash = (s) => s.replace(/\s+/g, ' ');

/** Routine name -> body text. */
function routines(code) {
  const starts = [...code.matchAll(/^(?:procedure|function)\s+(\w+)/gm)];
  const map = new Map();
  starts.forEach((m, i) => {
    map.set(m[1], code.slice(m.index, i + 1 < starts.length ? starts[i + 1].index : code.length));
  });
  return map;
}
const ROUTINES = routines(CODE);

describe('gateway.iss keeps the owner data safe, static check', () => {
  it('parses: BOM kept, and the sections and routines the assertions rely on exist', () => {
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect([...SECTIONS.keys()]).toEqual(['Setup', 'Languages', 'Messages', 'Files', 'Code']);
    expect(FILES.length).toBeGreaterThanOrEqual(14);
    expect(ROUTINES.has('CurUninstallStepChanged')).toBe(true);
    expect(ROUTINES.has('RunConfigure')).toBe(true);
  });

  it('has no section that deletes or runs anything behind the code (no UninstallDelete, InstallDelete, Run, UninstallRun, Dirs)', () => {
    for (const forbidden of ['UninstallDelete', 'InstallDelete', 'Run', 'UninstallRun', 'Dirs']) {
      expect(SECTIONS.has(forbidden), `[${forbidden}] appeared in gateway.iss`).toBe(false);
    }
  });

  it('[Files] writes only under {app} or under installs\\<version> of the data root, never into the data root itself', () => {
    const deployed = FILES.filter((f) => !f.flags.includes('dontcopy'));
    expect(deployed.length).toBeGreaterThanOrEqual(6);
    for (const f of deployed) {
      expect(f.destDir, f.line).toBeDefined();
      const ok =
        /^\{app\}(\\|$)/.test(f.destDir) ||
        f.destDir === '{commonappdata}\\{#GatewayRoot}\\installs\\{#AppVersion}';
      expect(ok, `DestDir outside program files: ${f.line}`).toBe(true);
      // A DestDir under installs\ may not climb back out or point at the data pieces.
      expect(f.destDir).not.toMatch(/\.\.|\\data(\\|$)|\\logs(\\|$)|\.env/i);
    }
    // The program copy under installs\ is the only {commonappdata} target (that is how updates are laid out).
    const underRoot = deployed.filter((f) => f.destDir.startsWith('{commonappdata}'));
    expect(underRoot).toHaveLength(1);
  });

  it('[Files] ships no data, config or key material, and every deployed file may overwrite only program files', () => {
    for (const f of FILES) {
      expect(f.source ?? '', f.line).not.toMatch(
        /\.env($|")|\.db|\.sqlite|cloud-link|\\data\\|\\keys?\\|keyset\.json|pin/i
      );
    }
    for (const f of FILES.filter((x) => !x.flags.includes('dontcopy'))) {
      expect(f.flags, f.line).toContain('ignoreversion');
      // Nothing is scheduled for removal when Setup ends or on the next boot.
      expect(f.flags.join(' '), f.line).not.toMatch(
        /deleteafterinstall|restartreplace|uninsrestartdelete/
      );
    }
  });

  it('the data root is a different folder from {app}: configure gets --root from the ProgramData path, never from {app}', () => {
    expect(squash(ROUTINES.get('GatewayRootDir'))).toContain(
      "ExpandConstant('{commonappdata}\\{#GatewayRoot}')"
    );
    expect(raw).toMatch(/DefaultDirName=\{autopf\}\\/);
    for (const name of ['RunConfigure', 'RunUninstallConfigure']) {
      expect(squash(ROUTINES.get(name))).toContain("' --root ' + QuoteArg(GatewayRootDir)");
      expect(ROUTINES.get(name)).not.toMatch(/--root[^;]*\{app\}/);
    }
  });

  it('Setup code never writes, copies over, renames or restarts-replace a file in the data root', () => {
    expect(CODE).not.toMatch(
      /\b(SaveStringToFile|SaveStringsToFile|RenameFile|FileCopy|DelayDeleteFile|RestartReplace|DeleteFile\s*\(\s*GatewayRootDir\s*\+\s*'\\(data|\.env))/
    );
    // CopyFile exists once, to place preflight scripts, and its callers all aim into {tmp}.
    expect(CODE.match(/\bCopyFile\s*\(/g)).toHaveLength(1);
    const copyCallers = [...CODE.matchAll(/CopyPreflightFile\([^)]*\)/g)].map((m) => m[0]);
    expect(copyCallers.length).toBeGreaterThanOrEqual(7);
    for (const call of copyCallers.filter((c) => !c.includes('const'))) {
      expect(call).toMatch(/BaseDir \+ '\\/);
    }
    expect(squash(ROUTINES.get('PreparePreflightFiles'))).toContain(
      "BaseDir := ExpandConstant('{tmp}\\gateway-preflight')"
    );
  });

  it('every DeleteFile aims at a scratch file or the install-last-error marker, never .env, data or a key', () => {
    const args = [...CODE.matchAll(/\bDeleteFile\s*\(([^)]*)\)/g)].map((m) => squash(m[1]).trim());
    expect(args.length).toBeGreaterThanOrEqual(4);
    for (const a of args) {
      expect(['OutputPath', "GatewayRootDir + '\\logs\\install-last-error.txt'"]).toContain(a);
    }
  });

  it('upgrade mode only passes --upgrade to configure; it is detected from the service and changes no file by itself', () => {
    const assigns = [...CODE.matchAll(/UpgradeDetected\s*:=\s*([^;]+);/g)].map((m) => m[1].trim());
    expect(assigns.length).toBeGreaterThanOrEqual(2);
    expect(new Set(assigns)).toEqual(new Set(['ServiceExists']));
    expect(squash(ROUTINES.get('RunConfigure'))).toMatch(
      /if UpgradeDetected then Params := Params \+ ' --upgrade';/
    );
    // configure.js is the only writer of .env, and it is told the existing .env was found, not regenerated.
    expect(CODE).not.toMatch(/--regenerate|--reset|--force|--fresh|--new-keys|--wipe/);
  });

  it('uninstall: DeleteDataOnUninstall starts False, is set only by a default-NO MsgBox that is skipped in silent runs', () => {
    const body = squash(ROUTINES.get('CurUninstallStepChanged'));
    const assigns = [...squash(CODE).matchAll(/DeleteDataOnUninstall\s*:=\s*(\w+)/g)].map(
      (m) => m[1]
    );
    expect(assigns).toEqual(['False', 'MsgBox']);
    expect(squash(CODE)).not.toMatch(/DeleteDataOnUninstall\s*:=\s*True/);
    // False first, then the question only when not UninstallSilent, default button NO, delete only on IDYES.
    expect(body).toMatch(
      /DeleteDataOnUninstall := False; if not UninstallSilent then DeleteDataOnUninstall := MsgBox\( '[^']+', mbConfirmation, MB_YESNO or MB_DEFBUTTON2 \) = IDYES;/
    );
    // The question names what goes (database, cloud link) and says it cannot be undone.
    expect(body).toMatch(
      /Obrisati i podatke lokala \(baza, veza sa oblakom\)\? Ovo se ne može poništiti\./
    );
  });

  it('uninstall: the data root is removed in one place only, gated by DeleteDataOnUninstall; installs\\ and current hold program files only', () => {
    const calls = [...CODE.matchAll(/\bDelTree\s*\(\s*(\w+)/g)].map((m) => m[1]);
    expect(calls.sort()).toEqual(['GatewayRootDir', 'InstallsPath']);
    expect(squash(CODE)).toMatch(
      /if DeleteDataOnUninstall and DirExists\(GatewayRootDir\) and not DelTree\(GatewayRootDir, True, True, True\) then/
    );
    expect(squash(CODE).match(/DelTree\(GatewayRootDir/g)).toHaveLength(1);
    expect(CODE.match(/\bRemoveDir\s*\(\s*(\w+)/g)).toEqual(['RemoveDir(CurrentPath']);
    // The answer is made before anything is stopped or removed.
    const b = ROUTINES.get('CurUninstallStepChanged');
    expect(b.indexOf('MsgBox(')).toBeLessThan(b.indexOf('RunUninstallConfigure'));
    expect(b.indexOf('RunUninstallConfigure')).toBeLessThan(b.indexOf('DelTree('));
  });

  it('uninstall configure step is called with --uninstall only and has no delete-data option', () => {
    const b = squash(ROUTINES.get('RunUninstallConfigure'));
    expect(b).toContain("' --uninstall --app '");
    expect(b).not.toMatch(/delete|purge|data/i);
  });
});
