import { readFileSync } from 'fs';
import { join } from 'path';

// cloud-api serves /updates/... outside the global prefix (see global-prefix.ts and
// test/updates-prefix.e2e-spec.ts); /api/v1/updates/... is a 404. A Caddy rewrite of
// /updates/* onto /api/v1 therefore breaks gateway self-update, and nothing else would notice
// because Caddy is never started in tests.
const caddyfile = readFileSync(
  join(__dirname, '../../../../infrastructure/https/Caddyfile'),
  'utf8',
);

// Body of `handle /updates/* { ... }`, comments stripped.
function updatesHandleBody(): string {
  const match = /handle\s+\/updates\/\*\s*\{([^}]*)\}/.exec(caddyfile);
  if (!match) throw new Error('Caddyfile has no `handle /updates/*` block');
  return match[1]
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
}

describe('infrastructure/https/Caddyfile /updates route', () => {
  it('proxies to cloud-api and does not rewrite onto /api/v1', () => {
    const body = updatesHandleBody();
    expect(body).toMatch(/reverse_proxy\s+127\.0\.0\.1:13000/);
    expect(body).not.toMatch(/rewrite|uri\s+(replace|prefix)|api\/v1/);
  });

  it('has no rewrite anywhere that targets /api/v1/updates', () => {
    const live = caddyfile
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    expect(live).not.toMatch(/api\/v1\{uri\}|api\/v1\/updates/);
  });
});
