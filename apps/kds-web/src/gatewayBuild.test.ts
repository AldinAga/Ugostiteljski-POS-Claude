// @vitest-environment node
import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';

/**
 * The gateway build is served from http://<LAN address>/kuhinja/. A service worker cannot
 * register on plain http, and the PWA manifest's scope and start_url ('/') would be wrong under
 * /kuhinja/, so that build must ship neither. The default build is built too, so this cannot pass
 * merely because the plugin stopped producing files altogether. It is also kds-web's first
 * runtime import across the package boundary (@pos/contracts), so the real bundler proves that
 * the import resolves.
 */
const outDirs: string[] = [];

async function buildInto(gateway: boolean): Promise<string> {
  const outDir = mkdtempSync(join(tmpdir(), gateway ? 'kds-gw-' : 'kds-def-'));
  outDirs.push(outDir);
  const previous = process.env.VITE_SERVED_BY_GATEWAY;
  if (gateway) process.env.VITE_SERVED_BY_GATEWAY = '1';
  else delete process.env.VITE_SERVED_BY_GATEWAY;
  try {
    await build({
      configFile: join(__dirname, '..', 'vite.config.ts'),
      logLevel: 'silent',
      build: { outDir, emptyOutDir: true, sourcemap: false },
    });
  } finally {
    if (previous === undefined) delete process.env.VITE_SERVED_BY_GATEWAY;
    else process.env.VITE_SERVED_BY_GATEWAY = previous;
  }
  return outDir;
}

afterAll(() => {
  for (const dir of outDirs) rmSync(dir, { recursive: true, force: true });
});

describe('the gateway build', () => {
  it('the default build has a service worker and a manifest (control)', async () => {
    const out = await buildInto(false);
    expect(existsSync(join(out, 'sw.js'))).toBe(true);
    expect(existsSync(join(out, 'manifest.webmanifest'))).toBe(true);
  }, 240_000);

  it('the gateway build has no service worker and no manifest', async () => {
    const out = await buildInto(true);
    expect(existsSync(join(out, 'sw.js'))).toBe(false);
    expect(existsSync(join(out, 'manifest.webmanifest'))).toBe(false);
    expect(existsSync(join(out, 'registerSW.js'))).toBe(false);
    const html = readFileSync(join(out, 'index.html'), 'utf8');
    expect(html).not.toContain('manifest');
    // Assets resolve under the path the gateway serves the app from.
    expect(html).toContain('/kuhinja/assets/');
    // The code check from @pos/contracts (its alphabet as a pattern) made it into the bundle.
    const bundle = readdirSync(join(out, 'assets'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => readFileSync(join(out, 'assets', f), 'utf8'))
      .join('\n');
    expect(bundle).toContain('[A-HJ-NP-Z2-9]{8}');
  }, 240_000);
});
