import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * infrastructure/nas/gen-secrets.js owns the staging env file, which holds the database password.
 * It must add PIN_LOOKUP_KEY to a file that predates it exactly once, never replace a key that is
 * there, and never leave a half-written or world-readable file behind.
 */
const SCRIPT = join(__dirname, '..', '..', '..', '..', 'infrastructure', 'nas', 'gen-secrets.js');

function run(file: string): string {
  return execFileSync(process.execPath, [SCRIPT, file], { encoding: 'utf8' });
}

describe('gen-secrets.js', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gen-secrets-'));
    file = join(dir, 'staging.env');
  });

  const oldFile = 'POSTGRES_PASSWORD=abc\nEMPLOYEE_ASSERTION_PRIVATE_KEY=zzz\nJWT_SECRET=j\n';
  const keyOf = (text: string) => /^PIN_LOOKUP_KEY=(.*)$/m.exec(text)?.[1];

  it('creates a 64-hex PIN_LOOKUP_KEY in a new file', () => {
    run(file);
    expect(keyOf(readFileSync(file, 'utf8'))).toMatch(/^[0-9a-f]{64}$/);
  });

  it('appends the key to an older file once and keeps every other line', () => {
    writeFileSync(file, oldFile);
    run(file);
    const text = readFileSync(file, 'utf8');
    expect(text.startsWith(oldFile)).toBe(true);
    expect(text.match(/^PIN_LOOKUP_KEY=/gm)).toHaveLength(1);
  });

  it('never changes a key that is already there', () => {
    writeFileSync(file, oldFile);
    run(file);
    const first = keyOf(readFileSync(file, 'utf8'));
    expect(run(file)).toContain('left unchanged');
    expect(keyOf(readFileSync(file, 'utf8'))).toBe(first);
  });

  it('rewrites an existing file through a temp file and leaves nothing behind', () => {
    writeFileSync(file, oldFile);
    run(file);
    expect(readdirSync(dir)).toEqual(['staging.env']);
  });

  (process.platform === 'win32' ? it.skip : it)('keeps the rewritten file at mode 600', () => {
    writeFileSync(file, oldFile, { mode: 0o644 });
    run(file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
