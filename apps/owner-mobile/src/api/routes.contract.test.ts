import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Guards against re-introducing calls to cloud-api routes that do not exist.
 *
 * The audited failures were all "the client calls a URL nobody implemented",
 * which unit-testing a single module can't catch. This scans the whole source
 * tree instead. Comments are stripped first so the explanatory doc-comments
 * that *name* the dead routes don't trip it.
 */

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [full] : [];
  });
}

function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const files = sourceFiles(SRC).map((path) => ({
  path,
  code: stripComments(readFileSync(path, 'utf8')),
}));

describe('cloud-api route contract', () => {
  it('finds source files to scan', () => {
    expect(files.length).toBeGreaterThan(5);
  });

  // Routes verified absent from apps/cloud-api's controllers.
  it.each([
    ['/auth/refresh', 'no refresh-token flow exists server-side'],
    ['/auth/logout', 'no server-side token revocation exists'],
    ['/auth/password-reset', 'no password-reset flow exists'],
    ['/auth/push-token', 'real route is POST /notifications/push-tokens'],
  ])('never calls %s (%s)', (route) => {
    const offenders = files.filter((f) => f.code.includes(route)).map((f) => f.path);
    expect(offenders).toEqual([]);
  });

  it('registers push tokens against the real notifications route', () => {
    const hook = files.find((f) => f.path.endsWith('usePushNotifications.ts'));
    expect(hook).toBeDefined();
    expect(hook!.code).toContain("'/notifications/push-tokens'");
  });
});
