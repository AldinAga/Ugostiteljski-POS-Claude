import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { CLAIM_CODE_KEY, CLAIM_EXPIRES_KEY, readClaimCode } from '../components/announce-worker.js';
import { setLocalConfig } from '../core/local-config.js';
import { runMigrations } from '../database/migrate.js';
import { registerStickerPage } from './sticker-page.js';

const ADDRESS = 'http://192.168.1.42:13100';

async function sticker(lanUrls: string[], hostname = 'KASA-PC') {
  const app = Fastify();
  registerStickerPage(app, { lanUrls: () => lanUrls, hostname: () => hostname });
  const res = await app.inject({ method: 'GET', url: '/nalepnica' });
  await app.close();
  return res;
}

describe('A6 sticker', () => {
  it('sticker shows the first LAN address and an inline svg QR', async () => {
    const res = await sticker([ADDRESS, 'http://10.0.0.5:13100']);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    // The first address, with its trailing slash, is what a person types; the second is not shown.
    expect(res.body).toContain(`${ADDRESS}/`);
    expect(res.body).not.toContain('10.0.0.5');
    expect(res.body).toContain('KASA-PC');
    expect(res.body).toContain('Kasa i kuhinja: otvorite ovu adresu');
    expect(res.body).toContain('Odštampaj');
    expect(res.body).toContain('/nalepnica.js');
    // A real QR is many dark modules drawn as one long path, not an empty <svg>.
    const svg = res.body.match(/<svg[\s\S]*?<\/svg>/)?.[0] ?? '';
    expect(svg).toMatch(/viewBox="0 0 \d+ \d+"/);
    const path = svg.match(/<path[^>]*stroke="#000000"[^>]*d="([^"]+)"/)?.[1] ?? '';
    expect(path.length).toBeGreaterThan(500);
    // A different address must give a different code, so the QR carries the address itself.
    const other = await sticker(['http://192.168.1.43:13100']);
    expect(other.body.match(/<svg[\s\S]*?<\/svg>/)?.[0]).not.toBe(svg);
  });

  it('sticker sets an A6 page size', async () => {
    const res = await sticker([ADDRESS]);
    expect(res.body).toMatch(/@page\s*\{\s*size:\s*A6;\s*margin:\s*6mm;?\s*\}/);
    expect(res.body).toContain('--accent: #f5a524');
  });

  it('sticker without addresses says so and has no svg', async () => {
    const res = await sticker([]);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(
      'Gateway trenutno ne vidi nijednu mrežnu adresu; priključite mrežu i osvežite stranu.'
    );
    expect(res.body).not.toContain('<svg');
    expect(res.body).not.toContain('http://');
  });

  it('sticker never contains a stored claim code', async () => {
    // The same storage the setup page reads the claim code from (announce-worker.ts).
    const db = new Database(':memory:');
    runMigrations(db);
    setLocalConfig(db, CLAIM_CODE_KEY, 'QWER7788');
    setLocalConfig(db, CLAIM_EXPIRES_KEY, new Date(Date.now() + 600_000).toISOString());
    expect(readClaimCode(db)?.code).toBe('QWER7788');

    const res = await sticker([ADDRESS]);
    // A real sticker, or the absence below proves nothing.
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(`${ADDRESS}/`);
    expect(res.body).not.toContain('QWER7788');
    expect(res.body).not.toContain('QWER 7788');
    db.close();
  });

  it('serves a script that wires the button to print and parses', async () => {
    const app = Fastify();
    registerStickerPage(app, { lanUrls: () => [ADDRESS], hostname: () => 'KASA-PC' });
    const res = await app.inject({ method: 'GET', url: '/nalepnica.js' });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('javascript');
    expect(res.body).toContain('window.print()');
    expect(() => new Function(res.body)).not.toThrow();
  });

  it('escapes the hostname', async () => {
    const res = await sticker([ADDRESS], '<b>x</b>');
    expect(res.body).not.toContain('<b>x</b>');
    expect(res.body).toContain('&lt;b&gt;x&lt;/b&gt;');
  });
});
