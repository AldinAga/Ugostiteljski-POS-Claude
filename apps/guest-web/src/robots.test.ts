/** @author Ald1n <https://ald1n.com> */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Without public/robots.txt the host answers /robots.txt with index.html, which Lighthouse
// (and crawlers) read as an invalid robots file.
const robots = readFileSync(resolve(__dirname, '../public/robots.txt'), 'utf8');
const lines = robots
  .split(/\r?\n/)
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith('#'));

describe('public/robots.txt', () => {
  it('has only valid directives', () => {
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toMatch(/^(User-agent|Disallow|Allow|Sitemap):\s*\S+/i);
  });

  it('addresses all crawlers', () => {
    expect(lines).toContain('User-agent: *');
  });

  it('does not block the site or the table link (/t/ would fail Lighthouse "blocked from indexing")', () => {
    expect(lines).not.toContain('Disallow: /');
    expect(lines).not.toContain('Disallow: /t/');
  });
});
