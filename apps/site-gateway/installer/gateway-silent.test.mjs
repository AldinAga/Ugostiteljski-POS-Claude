// Static check of the silent-install paths in gateway.iss. There is no Windows runner in CI and no
// test runs the Pascal, so this only reads the text: it proves the dialog calls are routed the way
// the README says, NOT what Inno Setup does at run time (see "What the static silent check does not
// prove" in the gateway README). A text check of this kind is easy to fool, so each assertion names
// the exact shape it relies on and fails when that shape changes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Pascal without comments; string literals are kept, and nothing inside them is touched. */
export function stripPascalComments(src) {
  let out = '';
  for (let i = 0; i < src.length;) {
    const c = src[i];
    if (c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== "'" && src[j] !== '\n') j += 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
    } else if (c === '{') {
      while (i < src.length && src[i] !== '}') i += 1;
      i += 1;
    } else if (c === '(' && src[i + 1] === '*') {
      i = src.indexOf('*)', i + 2) + 2;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/** Routine name -> body text. A routine runs until the next top-level procedure/function line. */
export function routines(code) {
  const starts = [...code.matchAll(/^(?:procedure|function)\s+(\w+)/gm)];
  const map = new Map();
  starts.forEach((m, i) => {
    map.set(m[1], code.slice(m.index, i + 1 < starts.length ? starts[i + 1].index : code.length));
  });
  return map;
}

// The BOM is read as bytes first: a string read would carry U+FEFF into the first token.
export function readIss(file = path.join(HERE, 'gateway.iss')) {
  const bytes = fs.readFileSync(file);
  const hasBom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  return { hasBom, code: stripPascalComments(bytes.subarray(hasBom ? 3 : 0).toString('utf8')) };
}

const PLAIN_MSGBOX = /(?<![\w.])MsgBox\s*\(/g;
const squash = (s) => s.replace(/\s+/g, ' ');
const callersOf = (map, name) =>
  [...map.entries()]
    .filter(([n, body]) => n !== name && new RegExp(`(?<!\\w)${name}\\s*\\(`).test(body))
    .map(([n]) => n)
    .sort();

describe('gateway.iss silent install, static check', () => {
  const { hasBom, code } = readIss();
  const map = routines(code);
  const body = (name) => {
    expect(map.has(name), `${name} not found in gateway.iss`).toBe(true);
    return map.get(name);
  };

  it('reads the file with its BOM and finds the routines the assertions rely on', () => {
    expect(hasBom).toBe(true);
    for (const n of [
      'InitializeSetup',
      'NextButtonClick',
      'RunConfigure',
      'CurUninstallStepChanged',
    ])
      body(n);
    expect(map.size).toBeGreaterThan(30);
  });

  it('uses no dialog API other than MsgBox and SuppressibleMsgBox', () => {
    expect(code).not.toMatch(/\b(InputBox|InputQuery|ShowMessage|MessageBox|TaskDialogMsgBox)\b/);
  });

  it('lets only three routines call plain MsgBox, and each one is guarded or button-only', () => {
    const where = [...map.entries()]
      .filter(([, b]) => (b.match(PLAIN_MSGBOX) ?? []).length > 0)
      .map(([n, b]) => `${n}:${(b.match(PLAIN_MSGBOX) ?? []).length}`)
      .sort();
    expect(where).toEqual([
      'CurUninstallStepChanged:1',
      'NextButtonClick:2',
      'OpenWithOriginalUser:1',
    ]);
  });

  it('NextButtonClick: the address dialogs sit inside "not WizardSilent", before the preflight branch', () => {
    const b = body('NextButtonClick');
    const guard = b.search(/if \(CurPageID = CentralAdminPage\.ID\) and not WizardSilent then/);
    const preflight = b.search(/if CurPageID = PreflightPage\.ID then/);
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(preflight).toBeGreaterThan(guard);
    const positions = [...b.matchAll(PLAIN_MSGBOX)].map((m) => m.index);
    expect(positions).toHaveLength(2);
    for (const p of positions) {
      expect(p).toBeGreaterThan(guard);
      expect(p).toBeLessThan(preflight);
    }
  });

  it('NextButtonClick: the preflight refusal uses SuppressibleMsgBox, so /SUPPRESSMSGBOXES silences it', () => {
    const tail = body('NextButtonClick').slice(
      body('NextButtonClick').search(/if CurPageID = PreflightPage\.ID then/)
    );
    expect(tail).toMatch(/SuppressibleMsgBox\(/);
    expect(tail).not.toMatch(PLAIN_MSGBOX);
  });

  it('CurUninstallStepChanged: the delete-data question is asked only when not UninstallSilent', () => {
    expect(squash(body('CurUninstallStepChanged'))).toMatch(
      /if not UninstallSilent then DeleteDataOnUninstall := MsgBox\(/
    );
  });

  it('plain MsgBox in OpenWithOriginalUser is reached only from button handlers and CurPageChanged', () => {
    expect(callersOf(map, 'OpenWithOriginalUser')).toEqual([
      'AddressHelpButtonClick',
      'AdminButtonClick',
      'OpenBrowserApp',
    ]);
    // CurPageChanged is listed on purpose: it calls OpenBrowserApp for the link page. That this page
    // is never shown in a silent run is Inno Setup behaviour this file cannot show.
    expect(callersOf(map, 'OpenBrowserApp')).toEqual(['CurPageChanged', 'StickerButtonClick']);
    for (const h of ['AddressHelpButtonClick', 'AdminButtonClick', 'StickerButtonClick'])
      expect(code).toMatch(new RegExp(`\\.OnClick := @${h};`));
    // Nothing else may call the two helpers without being listed above.
    expect(callersOf(map, 'AddressHelpButtonClick')).toEqual([]);
  });

  it('InitializeSetup: leaves at once when not silent, and every dialog it can show is suppressible', () => {
    const b = squash(body('InitializeSetup'));
    expect(b).toMatch(/Result := True; if not WizardSilent then exit;/);
    expect(b).not.toMatch(PLAIN_MSGBOX);
    expect(b.match(/SuppressibleMsgBox\(/g)).toHaveLength(2);
  });

  it('InitializeSetup: a refused address logs, shows the suppressible box, then returns False', () => {
    const b = squash(body('InitializeSetup'));
    expect(b).toMatch(
      /if Problem <> '' then begin Log\('Central admin address refused: ' \+ Problem\); SuppressibleMsgBox\(Problem, mbError, MB_OK, IDOK\); Result := False; end;/
    );
    // A foreign host needs the explicit switch in a silent run.
    expect(b).toMatch(/\{param:AllowOtherCentralAdmin\|\}'\) <> '1'/);
    // An unreadable .env is refused the same way (log, suppressible box, False, exit).
    expect(b).toMatch(
      /ExistingReadFailed then begin Log\('The existing \.env could not be read[^']*'\); SuppressibleMsgBox\([^;]*IDOK\); Result := False; exit; end;/
    );
    // The exit code comes from Inno Setup (False from InitializeSetup), not from this file.
    expect(b).not.toMatch(/ExitProcess/);
  });

  it('RunConfigure: a failure shows a suppressible box, restores the service, then ExitProcess(4)', () => {
    const b = body('RunConfigure');
    expect(b).not.toMatch(PLAIN_MSGBOX);
    const box = b.indexOf('SuppressibleMsgBox(ConfigureFailureText');
    const restore = b.indexOf('RestartPreviousServiceIfNeeded;');
    const exit = b.indexOf('ExitProcess(4);');
    expect(box).toBeGreaterThanOrEqual(0);
    expect(restore).toBeGreaterThan(box);
    expect(exit).toBeGreaterThan(restore);
  });

  it('the uninstall failure paths each end in SuppressibleMsgBox then ExitProcess(1)', () => {
    const b = squash(body('CurUninstallStepChanged'));
    expect(
      b.match(/SuppressibleMsgBox\(FailureText, mbError, MB_OK, IDOK\); ExitProcess\(1\);/g)
    ).toHaveLength(4);
  });
});
