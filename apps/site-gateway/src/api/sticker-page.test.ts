import Database from 'better-sqlite3';
import helmet from '@fastify/helmet';
import Fastify from 'fastify';
import QRCode from 'qrcode';
import { describe, expect, it } from 'vitest';
import { gatewayHelmetOptions } from './app-hosting.js';
import { CLAIM_CODE_KEY, CLAIM_EXPIRES_KEY, readClaimCode } from '../components/announce-worker.js';
import { setLocalConfig } from '../core/local-config.js';
import { runMigrations } from '../database/migrate.js';
import { NO_ADDRESS_TEXT, registerStickerPage } from './sticker-page.js';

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
    // The QR encodes exactly the printed address, trailing slash included.
    expect(svg).toBe(
      (await QRCode.toString(`${ADDRESS}/`, { type: 'svg', errorCorrectionLevel: 'M' })).trim()
    );
    const other = await sticker(['http://192.168.1.43:13100']);
    expect(other.body.match(/<svg[\s\S]*?<\/svg>/)?.[0]).not.toBe(svg);
  });

  it('prints and encodes only the origin of an operator-set address', async () => {
    const res = await sticker([
      'http://admin:hunter2@kasa.example.rs:8080/secret/path?token=abc#frag',
    ]);
    expect(res.body).toContain('http://kasa.example.rs:8080/');
    for (const leak of ['hunter2', 'admin:', 'secret', 'token', 'abc', 'frag']) {
      expect(res.body).not.toContain(leak);
    }
    const svg = res.body.match(/<svg[\s\S]*?<\/svg>/)?.[0];
    expect(svg).toBe(
      (
        await QRCode.toString('http://kasa.example.rs:8080/', {
          type: 'svg',
          errorCorrectionLevel: 'M',
        })
      ).trim()
    );
  });

  it('skips an entry that is not an http(s) URL instead of printing it', async () => {
    const res = await sticker(['javascript:alert(1)', 'not a url', ADDRESS]);
    expect(res.body).toContain(`${ADDRESS}/`);
    expect(res.body).not.toContain('javascript');
    const none = await sticker(['not a url']);
    expect(none.body).toContain(NO_ADDRESS_TEXT);
    expect(none.body).not.toContain('<svg');
  });

  it('escapes a hostile address in the text and the aria-label', async () => {
    const res = await sticker(['http://a/"><script>x</script>']);
    // Only the origin survives, so nothing hostile reaches the markup at all...
    expect(res.body).not.toContain('<script>x');
    expect(res.body).not.toContain('"><script>');
    // ...and the page still has exactly one script element: the same-origin print script.
    expect(res.body.match(/<script/g)).toHaveLength(1);
    // The escaper itself is exercised through a host that carries quote-like characters.
    const quoted = await sticker(["http://it's.example/"]);
    expect(quoted.body).toContain('http://it&#39;s.example/');
    expect(quoted.body).not.toContain("it's");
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

    // The claim code lives in the SAME app: a probe route proves it is reachable there, so the
    // sticker's silence about it is the page's doing and not an empty app's.
    const app = Fastify();
    app.get('/probe', async () => readClaimCode(db));
    registerStickerPage(app, { lanUrls: () => [ADDRESS], hostname: () => 'KASA-PC' });
    const probe = await app.inject({ method: 'GET', url: '/probe' });
    const res = await app.inject({ method: 'GET', url: '/nalepnica' });
    await app.close();
    expect(probe.body).toContain('QWER7788');
    // A real sticker, or the absence below proves nothing.
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(`${ADDRESS}/`);
    expect(res.body).not.toContain('QWER7788');
    expect(res.body).not.toContain('QWER 7788');
    db.close();
  });

  it('under the gateway CSP the page loads its script from self and has no inline script', async () => {
    const app = Fastify();
    await app.register(helmet, gatewayHelmetOptions());
    registerStickerPage(app, { lanUrls: () => [ADDRESS], hostname: () => 'KASA-PC' });
    const res = await app.inject({ method: 'GET', url: '/nalepnica' });
    await app.close();
    const csp = String(res.headers['content-security-policy']);
    expect(csp).toMatch(/script-src 'self'(;|$)/);
    expect(csp.match(/script-src [^;]*/)?.[0]).not.toContain('unsafe-inline');
    // Every script element must be a same-origin file; an inline body would be blocked by that CSP.
    const scripts = [...res.body.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, attrs, inline] of scripts) {
      expect(attrs).toMatch(/\bsrc="\/[^"]+"/);
      expect(inline?.trim()).toBe('');
    }
    expect(res.body).not.toMatch(/\son[a-z]+\s*=/i);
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
