import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// App.tsx cannot be rendered in this harness, so guard its splash-gate source: a cold start must
// restore the persisted full licence lock before the first screen reads data.
describe('App splash gate', () => {
  it('awaits hydrateLicenceLock before setIsReady(true)', () => {
    const src = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
    const gate = src.slice(src.indexOf('async function prepare'), src.indexOf('setIsReady(true)'));
    expect(gate).toMatch(/await Promise\.all\([\s\S]*?hydrateLicenceLock\(\)/);
  });
});
