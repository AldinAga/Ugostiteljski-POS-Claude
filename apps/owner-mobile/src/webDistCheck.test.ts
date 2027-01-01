import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const CHECKER = fileURLToPath(new URL('../scripts/check-web-dist.mjs', import.meta.url));
const BUNDLE = '_expo/static/js/web/index-abc123.js';
const ENTRY = `<script src="/${BUNDLE}" defer></script>`;

describe('check-web-dist', () => {
  let dist: string;
  beforeEach(() => {
    dist = mkdtempSync(join(tmpdir(), 'owner-web-dist-'));
  });
  afterEach(() => {
    rmSync(dist, { recursive: true, force: true });
  });

  function check(html: string, bundleContents: string | null = 'globalThis.appStarted = true;') {
    const index = join(dist, 'index.html');
    writeFileSync(index, html);
    if (bundleContents !== null) {
      const bundle = join(dist, BUNDLE);
      mkdirSync(dirname(bundle), { recursive: true });
      writeFileSync(bundle, bundleContents);
    }
    return spawnSync(process.execPath, [CHECKER, index], { encoding: 'utf8' });
  }

  it('prihvata stranicu sa postojećom ulaznom skriptom', () => {
    const result = check(`<html><body><div id="root"></div>${ENTRY}</body></html>`);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });
  it('prihvata src u jednostrukim navodnicima', () => {
    const result = check(`<body><script defer src='/${BUNDLE}'></script></body>`);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });
  it('prihvata ispravno kodiranu putanju ulazne skripte', () => {
    const result = check(ENTRY.replace('index-', 'index%2D'));
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });
  it.each(['index%252Dabc123.js', 'index%ZZabc123.js', 'nested%2F..%2Findex-abc123.js'])(
    'odbija nevažeću putanju ulazne skripte %s',
    (filename) => {
      const result = check(ENTRY.replace('index-abc123.js', filename));
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/nema ulazne skripte/i);
    }
  );
  it('odbija izvoz bez datoteke ulazne skripte', () => {
    const result = check(`<body>${ENTRY}</body>`, null);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/nedostaje.*index-abc123\.js/i);
  });
  it('odbija praznu datoteku ulazne skripte', () => {
    const result = check(`<body>${ENTRY}</body>`, '');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/prazna.*index-abc123\.js/i);
  });
  it('odbija ulaznu skriptu unutar ugnježdenih template tagova', () => {
    const result = check(`<body><template><template></template>${ENTRY}</template></body>`);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/nema ulazne skripte/i);
  });
  it('odbija stranicu u kojoj je ulazna skripta samo tekst unutar noscript taga', () => {
    const result = check(`<body><noscript>${ENTRY}</noscript></body>`);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/nema ulazne skripte/i);
  });
  it.each(['xmp', 'noembed', 'noframes', 'plaintext'])(
    'odbija ulaznu skriptu koja je samo tekst unutar %s taga',
    (tag) => {
      const result = check(`<body><${tag}>${ENTRY}</${tag}></body>`);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/nema ulazne skripte/i);
    }
  );
  it.each(['', '</script', '</scriptx>'])('odbija skriptu bez završnog taga (%j)', (end) => {
    const result = check(`<body><script src="/${BUNDLE}" defer>${end}`);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/nema ulazne skripte/i);
  });
  it.each(['', './', '../'])(
    'odbija ulaznu putanju sa prefiksom %j koja zavisi od trenutne rute',
    (prefix) => {
      const result = check(`<body><script src="${prefix}${BUNDLE}" defer></script></body>`);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/mora da počinje/i);
    }
  );
  it('odbija stranicu kada putanja postoji samo u data-src atributu', () => {
    const result = check(`<body><script data-src="/${BUNDLE}"></script></body>`);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/inline skriptu/i);
  });
  it.each(['https://example.com', '//example.com'])('odbija ulaznu skriptu sa %s', (origin) => {
    const result = check(`<body><script src="${origin}/${BUNDLE}" defer></script></body>`);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/script-src 'self'/);
  });
  it('odbija ulaznu skriptu skrivenu u komentaru', () => {
    const html = `<html><head><!-- note ${ENTRY}\n</body>; --></head><body><div id="root"></div></body></html>`;
    const result = check(html);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/nema ulazne skripte/i);
  });
  it('odbija stranicu bez ulazne skripte', () => {
    const result = check('<html><body><div id="root"></div></body></html>');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/nema ulazne skripte/i);
  });
  it('odbija inline skriptu koju CSP blokira', () => {
    const result = check(`<body>${ENTRY}<script>alert(1)</script></body>`);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/inline skriptu/i);
  });
});
