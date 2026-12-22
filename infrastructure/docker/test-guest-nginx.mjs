// Run: node infrastructure/docker/test-guest-nginx.mjs
// Static checks of the guest-web production nginx template (no nginx binary needed). If `nginx`
// is on PATH the rendered config is also run through `nginx -t`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const tpl = readFileSync(join(dir, process.env.GUEST_TEMPLATE ?? 'nginx-guest.conf.template'), 'utf8');
const dockerfile = readFileSync(join(dir, 'Dockerfile.guest-web'), 'utf8');
const compose = readFileSync(join(dir, 'docker-compose.yml'), 'utf8');

// The allowlisted proxy location, matched as nginx would (case-insensitive regex).
const allow = new RegExp(tpl.match(/location ~\* (\S+) \{/)[1], 'i');

test('only the guest endpoints are forwarded', () => {
  for (const p of [
    '/api/backend/guest/session',
    '/api/backend/guest/requests',
    '/api/backend/guest/orders/abc/status',
    '/api/backend/catalog/categories',
    '/api/backend/catalog/products',
    '/api/backend/orders',
    '/api/backend/orders/abc/items',
    '/api/backend/orders/abc/send-to-kitchen',
  ])
    assert.ok(allow.test(p), `${p} must be forwarded`);
});

test('staff, internal and central paths are not forwarded, case variants included', () => {
  for (const p of [
    '/api/backend/internal/jobs/daily-summary',
    '/api/backend/Internal/jobs/daily-summary',
    '/api/backend/central/tenants',
    '/api/backend/auth/login',
    '/api/backend/devices',
    '/api/backend/guestx/session',
    '/api/backend/catalogue',
  ])
    assert.ok(!allow.test(p), `${p} must not be forwarded`);
  assert.match(tpl, /location \^~ \/api\/backend\/ \{[\s\S]*?\n        return 404;/);
});

test('upstream is the envsubst origin and /api/backend becomes /api/v1', () => {
  assert.match(tpl, /set \$cloud_api_upstream "\$\{CLOUD_API_ORIGIN\}";/);
  assert.match(tpl, /rewrite \^\/api\/backend\/\(\.\*\)\$ \/api\/v1\/\$1 break;/);
  assert.match(tpl, /proxy_ssl_server_name on;/);
  assert.match(tpl, /proxy_set_header Host \$proxy_host;/);
});

test('a browser cannot present a staff identity or cookie through the guest host', () => {
  assert.match(tpl, /proxy_set_header x-proxy-identity "";/);
  assert.match(tpl, /proxy_set_header Cookie "";/);
  assert.doesNotMatch(tpl, /PROXY_IDENTITY/);
});

test('CSP pins connect-src to self and scripts to self', () => {
  const csp = tpl.match(/add_header Content-Security-Policy "([^"]*)"/)[1];
  assert.match(csp, /connect-src 'self';/);
  assert.match(csp, /script-src 'self';/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe/);
});

test('no HSTS directive (TLS is terminated upstream)', () => {
  assert.doesNotMatch(tpl, /^\s*add_header\s+Strict-Transport-Security/m);
});

test('Dockerfile installs the template, limits envsubst, defaults to the public API', () => {
  assert.match(dockerfile, /COPY infrastructure\/docker\/nginx-guest\.conf\.template \/etc\/nginx\/templates\/default\.conf\.template/);
  assert.match(dockerfile, /NGINX_ENVSUBST_FILTER="\^\(CLOUD_API_ORIGIN\)\$"/);
  assert.match(dockerfile, /CLOUD_API_ORIGIN=https:\/\/api-pos\.ald1n\.com/);
  assert.doesNotMatch(dockerfile, /nginx-spa\.conf/);
});

test('compose keeps the dev stack on the internal cloud-api', () => {
  const svc = compose.slice(compose.indexOf('  guest-web:'), compose.indexOf('  owner-mobile-web:'));
  assert.match(svc, /CLOUD_API_ORIGIN: \$\{GUEST_WEB_CLOUD_API_ORIGIN:-http:\/\/cloud-api:3000\}/);
});

test('envsubst render leaves no placeholder and uses the given origin', () => {
  const r = spawnSync('envsubst', ['${CLOUD_API_ORIGIN}'], {
    input: tpl,
    encoding: 'utf8',
    env: { ...process.env, CLOUD_API_ORIGIN: 'https://api.example.test' },
  });
  if (r.error) return console.log('envsubst unavailable, render check skipped');
  assert.doesNotMatch(r.stdout, /\$\{CLOUD_API_ORIGIN\}/);
  assert.match(r.stdout, /set \$cloud_api_upstream "https:\/\/api\.example\.test";/);
  if (spawnSync('nginx', ['-v']).error) return console.log('nginx unavailable, nginx -t skipped');
  const d = mkdtempSync(join(tmpdir(), 'guest-nginx-'));
  const conf = join(d, 'nginx.conf');
  writeFileSync(conf, `events {}\nhttp {\n${r.stdout}\n}\n`);
  execFileSync('nginx', ['-t', '-c', conf]);
});
