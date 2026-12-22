// Run: node infrastructure/docker/test-kds-nginx.mjs
// Static checks of the kds-web production nginx template (no nginx binary needed). If `nginx`
// is on PATH the rendered config is also run through `nginx -t`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const tpl = readFileSync(join(dir, process.env.KDS_TEMPLATE ?? 'nginx-kds.conf.template'), 'utf8');
const dockerfile = readFileSync(join(dir, 'Dockerfile.kds-web'), 'utf8');

// Body of a location block, e.g. location('= /ws/kds').
const location = (sig) => {
  const start = tpl.indexOf(`location ${sig} {`);
  assert.ok(start >= 0, `location ${sig} missing`);
  return tpl.slice(start, tpl.indexOf('\n    }', start));
};

for (const sig of ['/api/backend/', '= /ws/kds']) {
  test(`${sig} sends both headers the kds-web client expects`, () => {
    const b = location(sig);
    assert.match(b, /proxy_set_header x-proxy-identity "\$\{PROXY_IDENTITY_KDS_WEB\}";/);
    assert.match(b, /proxy_set_header x-client-cookie-capable "1";/);
    assert.match(b, /proxy_ssl_server_name on;/);
    assert.match(b, /proxy_set_header Host \$proxy_host;/);
    assert.match(b, /proxy_pass \$cloud_api_upstream;/);
    assert.match(b, /set \$cloud_api_upstream "\$\{CLOUD_API_ORIGIN\}";/);
  });
}

test('/api/backend is rewritten to /api/v1', () => {
  assert.match(location('/api/backend/'), /rewrite \^\/api\/backend\/\(\.\*\)\$ \/api\/v1\/\$1 break;/);
});

test('/ws/kds upgrades and keeps long-lived sockets open', () => {
  const b = location('= /ws/kds');
  assert.match(b, /proxy_http_version 1\.1;/);
  assert.match(b, /proxy_set_header Upgrade \$http_upgrade;/);
  assert.match(b, /proxy_set_header Connection "upgrade";/);
  assert.match(b, /proxy_read_timeout 3600s;/);
  assert.match(b, /proxy_send_timeout 3600s;/);
});

test('internal and central paths stay blocked before the proxy', () => {
  assert.ok(tpl.indexOf('/api/backend/internal') < tpl.indexOf('location /api/backend/ {'));
  assert.match(tpl, /location \^~ \/api\/backend\/central\/ \{\s*return 404;/);
});

test('no HSTS directive (TLS is terminated upstream, see nginx-spa.conf)', () => {
  assert.doesNotMatch(tpl, /^\s*add_header\s+Strict-Transport-Security/m);
});

test('no hardcoded identity: only the two envsubst placeholders, no literal value', () => {
  const values = [...tpl.matchAll(/x-proxy-identity\s+"([^"]*)"/g)].map((m) => m[1]);
  assert.equal(values.length, 2);
  for (const v of values) assert.equal(v, '${PROXY_IDENTITY_KDS_WEB}');
  assert.doesNotMatch(dockerfile, /^\s*(ENV|ARG)\s+PROXY_IDENTITY/m);
});

test('Dockerfile installs the template, limits envsubst, fails closed without identity', () => {
  assert.match(dockerfile, /COPY infrastructure\/docker\/nginx-kds\.conf\.template \/etc\/nginx\/templates\/default\.conf\.template/);
  assert.match(dockerfile, /NGINX_ENVSUBST_FILTER="\^\(PROXY_IDENTITY_KDS_WEB\|CLOUD_API_ORIGIN\)\$"/);
  assert.match(dockerfile, /CLOUD_API_ORIGIN=https:\/\/api-pos\.ald1n\.com/);
  assert.match(dockerfile, /\$\{PROXY_IDENTITY_KDS_WEB:\?/);
});

test('envsubst render leaves no placeholder and uses the given values', () => {
  const r = spawnSync('envsubst', ['${PROXY_IDENTITY_KDS_WEB} ${CLOUD_API_ORIGIN}'], {
    input: tpl,
    encoding: 'utf8',
    env: { ...process.env, PROXY_IDENTITY_KDS_WEB: 'sentinel-id-123', CLOUD_API_ORIGIN: 'https://api.example.test' },
  });
  if (r.error) return console.log('envsubst unavailable, render check skipped');
  assert.doesNotMatch(r.stdout, /\$\{(PROXY_IDENTITY_KDS_WEB|CLOUD_API_ORIGIN)\}/);
  assert.equal(r.stdout.split('sentinel-id-123').length - 1, 2);
  assert.match(r.stdout, /set \$cloud_api_upstream "https:\/\/api\.example\.test";/);
  if (spawnSync('nginx', ['-v']).error) return console.log('nginx unavailable, nginx -t skipped');
  const d = mkdtempSync(join(tmpdir(), 'kds-nginx-'));
  const conf = join(d, 'nginx.conf');
  writeFileSync(conf, `events {}\nhttp {\n${r.stdout}\n}\n`);
  execFileSync('nginx', ['-t', '-c', conf]);
});
