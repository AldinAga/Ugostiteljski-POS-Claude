import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * internal/* (worker jobs, demo administration) must not be reachable from the public edge: the
 * token is the second barrier, not the only one. These read the real proxy configs.
 */
const infra = (...p: string[]) => join(__dirname, '../../../../../infrastructure', ...p);

describe('public edge hides /api/v1/internal/*', () => {
  it('Caddy answers 404 for internal paths BEFORE the generic /api/v1/* proxy', () => {
    const caddy = readFileSync(infra('https', 'Caddyfile'), 'utf8');

    const matcher = caddy.match(/^\s*@internal\s+path\s+(.+)$/m);
    expect(matcher).not.toBeNull();
    expect(matcher![1]).toContain('/api/v1/internal/*');
    const block = caddy.match(/handle @internal \{([^}]*)\}/);
    expect(block![1]).toContain('respond "Not found" 404');
    expect(caddy.indexOf('handle @internal')).toBeLessThan(caddy.indexOf('handle /api/v1/*'));
  });

  it('nginx (SPA containers) answers 404 for /api/backend/internal case-insensitively', () => {
    const nginx = readFileSync(infra('docker', 'nginx-spa.conf'), 'utf8');

    // `~*` is nginx's case-insensitive regex match; the pattern is run here the same way.
    const rule = nginx.match(/location ~\* (\S*internal\S*) \{\s*return 404;/);
    expect(rule).not.toBeNull();
    const blocked = new RegExp(rule![1], 'i');
    for (const path of ['/api/backend/internal', '/api/backend/Internal/jobs/daily-summary']) {
      expect(blocked.test(path)).toBe(true);
    }
    expect(blocked.test('/api/backend/health')).toBe(false);
    expect(nginx.indexOf(rule![0])).toBeLessThan(nginx.indexOf('location /api/backend/ {'));
  });

  it('no compose file publishes the internal token to a service that has no use for it', () => {
    for (const f of [infra('docker', 'docker-compose.yml'), infra('nas', 'docker-compose.yml')]) {
      const lines = readFileSync(f, 'utf8').split('\n');
      const holders = lines.filter((l) => /DEMO_ADMIN_TOKEN:/.test(l));
      // cloud-api only: one holder per file.
      expect(holders).toHaveLength(1);
    }
  });
});
