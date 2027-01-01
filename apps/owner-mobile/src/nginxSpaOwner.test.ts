import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const docker = join(__dirname, '..', '..', '..', 'infrastructure', 'docker');
const read = (f: string) => readFileSync(join(docker, f), 'utf8').replace(/\r\n/g, '\n');
const owner = read('nginx-spa-owner.conf');
const shared = read('nginx-spa.conf');

// Everything except comments and the header directives that are meant to differ.
const body = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(
      (l) =>
        l &&
        !l.startsWith('#') &&
        !/^(add_header (Content-Security-Policy|Referrer-Policy|Permissions-Policy)|types \{ \}$|default_type application\/manifest|~\^\/\(icon-192|proxy_hide_header|set \$csp_connect_src|include \/etc\/nginx\/csp\.d)/.test(
          l
        )
    );

describe('nginx-spa-owner.conf', () => {
  it('ima strogi CSP, a zajednička konfiguracija ga nema u toj formi', () => {
    expect(owner).toMatch(
      /add_header Content-Security-Policy "default-src 'self'; script-src 'self';/
    );
    expect(owner).toContain("connect-src 'self';");
    expect(owner).toContain("frame-ancestors 'none'");
    expect(owner).toContain("object-src 'none'");
    expect(owner).toContain("base-uri 'self'");
    expect(owner).not.toMatch(/script-src[^;"]*unsafe-/);
    expect(shared).not.toContain("connect-src 'self';");
    expect(shared).toContain('$csp_connect_src');
  });
  it('ostala zaglavlja su na server nivou sa always, a location blokovi nemaju add_header', () => {
    for (const h of ['X-Content-Type-Options "nosniff"', 'Referrer-Policy "no-referrer"']) {
      expect(owner).toContain(`add_header ${h} always;`);
    }
    expect(owner).toMatch(
      /add_header Permissions-Policy "geolocation=\(\), camera=\(\), microphone=\(\), payment=\(\), usb=\(\), serial=\(\), bluetooth=\(\)" always;/
    );
    // add_header inside a location block would drop the server-level headers there.
    const inLocations = owner.split('\n').filter((l) => /^\s{8,}add_header/.test(l));
    expect(inLocations).toEqual([]);
  });
  it('API lokacija skriva zaglavlja cloud-api da se ne dupliraju', () => {
    const api = owner.slice(owner.indexOf('location /api/backend/ {'));
    for (const h of [
      'Content-Security-Policy',
      'X-Frame-Options',
      'X-Content-Type-Options',
      'Referrer-Policy',
      'Permissions-Policy',
    ]) {
      expect(api.slice(0, api.indexOf('location = /ws/kds'))).toContain(`proxy_hide_header ${h};`);
    }
  });
  it('img-src dozvoljava logo sa produkcijskog i staging API origina, bez zvezdice i opšteg https:', () => {
    const img = owner.match(/img-src ([^;]*);/)?.[1] ?? '';
    expect(img).toContain('https://api-pos.ald1n.com');
    expect(img).toContain('https://api-staging.ald1n.com');
    expect(img).toContain('http://192.168.1.199:13000');
    expect(img.split(' ')).not.toContain('*');
    expect(img.split(' ')).not.toContain('https:');
  });
  it('manifest ima application/manifest+json i no-cache, ikone kratak cache, bez gubitka zaglavlja', () => {
    expect(owner).not.toMatch(/add_type/); // Apache directive, nginx -t rejects it
    expect(owner).toMatch(
      /location = \/manifest\.webmanifest \{\s+types \{ \}\s+default_type application\/manifest\+json;\s+try_files \$uri =404;/
    );
    expect(owner.indexOf('location = /manifest.webmanifest')).toBeLessThan(
      owner.indexOf('location / {')
    );
    expect(owner).toMatch(/~\^\/manifest\\\.webmanifest\$\s+"no-cache";/);
    expect(owner).toMatch(/apple-touch-icon\)\\\.png\$\s+"public, max-age=\d+";/);
    // manifest-src falls back to default-src 'self', which covers /manifest.webmanifest.
    expect(owner).not.toContain('manifest-src');
    expect(owner).not.toMatch(/script-src[^;"]*unsafe-/);
    const loc = owner.slice(owner.indexOf('location = /manifest.webmanifest'));
    expect(loc.slice(0, loc.indexOf('}'))).not.toContain('add_header');
  });
  it('osim zaglavlja je identična zajedničkoj (ruta, proxy, blokade)', () => {
    expect(body(owner)).toEqual(body(shared));
  });
});
