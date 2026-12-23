/** @author Ald1n <https://ald1n.com> */
// Static check of the layout tree: every page (and the not-found / error screens) must render
// "Nazad na vrh", directly or through a parent layout. A new page.tsx outside such a layout fails here.
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { dirname, join, resolve } from 'path';

const root = resolve(__dirname, '..');
const appDir = join(root, 'app');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const read = (p: string) => readFileSync(p, 'utf8');
// DashboardShell mounts BackToTop itself (asserted below).
const rendersBackToTop = (p: string) => /<(BackToTop|DashboardShell)\b/.test(read(p));

function coveredBy(file: string): string | null {
  if (rendersBackToTop(file)) return file;
  for (let d = dirname(file); d.startsWith(appDir); d = dirname(d)) {
    const layout = join(d, 'layout.tsx');
    if (existsSync(layout) && rendersBackToTop(layout)) return layout;
  }
  return null;
}

describe('Back to top coverage', () => {
  const pages = walk(appDir).filter((f) => /[\\/](page|not-found|error)\.tsx$/.test(f));

  it('finds the pages (guards against a wrong path making the loop vacuous)', () => {
    expect(pages.length).toBeGreaterThanOrEqual(20);
  });

  it.each(pages.map((p) => [p.slice(appDir.length)]))('%s renders BackToTop', (rel) => {
    expect(coveredBy(join(appDir, rel as string)), `${rel} has no BackToTop`).not.toBeNull();
  });

  it('DashboardShell really mounts BackToTop', () => {
    expect(read(join(root, 'components/DashboardShell.tsx'))).toMatch(/<BackToTop\s*\/>/);
  });

  it('BackToTop keeps its aria-label and visible focus ring', () => {
    const src = read(join(root, 'components/BackToTop.tsx'));
    expect(src).toContain('aria-label="Nazad na vrh"');
    expect(src).toContain('focus-visible:ring-2');
    expect(src).toContain('motion-reduce:');
  });
});
