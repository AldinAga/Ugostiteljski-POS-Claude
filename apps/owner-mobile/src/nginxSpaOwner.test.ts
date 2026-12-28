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
        !/^(add_header (Content-Security-Policy|Referrer-Policy|Permissions-Policy)|proxy_hide_header|set \$csp_connect_src|include \/etc\/nginx\/csp\.d)/.test(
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
    for (const h of [
      'X-Content-Type-Options "nosniff"',
      'Referrer-Policy "strict-origin-when-cross-origin"',
    ]) {
      expect(owner).toContain(`add_header ${h} always;`);
    }
    expect(owner).toMatch(
      /add_header Permissions-Policy "camera=\(\), microphone=\(\), geolocation=\(\)" always;/
    );
    // add_header inside a location block would drop the server-level headers there.
    const inLocations = owner.split('\n').filter((l) => /^\s{8,}add_header/.test(l));
    expect(inLocations).toEqual([]);
  });
  it('API lokacija skriva zaglavlja cloud-api da se ne dupliraju', () => {
    const api = owner.slice(owner.indexOf('location /api/backend/ {'));
    for (const h of ['Content-Security-Policy', 'X-Content-Type-Options', 'Referrer-Policy']) {
      expect(api.slice(0, api.indexOf('location = /ws/kds'))).toContain(`proxy_hide_header ${h};`);
    }
  });
  it('osim zaglavlja je identična zajedničkoj (ruta, proxy, blokade)', () => {
    expect(body(owner)).toEqual(body(shared));
  });
});
