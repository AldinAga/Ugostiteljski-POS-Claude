import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const pub = join(__dirname, '..', 'public');
const manifest = JSON.parse(readFileSync(join(pub, 'manifest.webmanifest'), 'utf8'));
const html = readFileSync(join(pub, 'index.html'), 'utf8');

// PNG IHDR: width at 16, height at 20, colour type at 25 (2 = RGB, 6 = RGBA).
const png = (file: string) => {
  const b = readFileSync(file);
  expect(b.subarray(1, 4).toString()).toBe('PNG');
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), colorType: b[25] };
};
const hex = /^#[0-9a-fA-F]{6}$/;

describe('web manifest', () => {
  it('ima obavezna polja i ispravne vrednosti', () => {
    expect(manifest.name).toBe('Ugostiteljski POS - Vlasnik');
    expect(manifest.short_name.length).toBeLessThanOrEqual(12);
    expect(manifest.short_name.length).toBeGreaterThan(0);
    expect(manifest.display).toBe('standalone');
    expect(manifest.lang).toBe('sr');
    expect(manifest.start_url.startsWith('/')).toBe(true);
    expect(manifest.scope.startsWith('/')).toBe(true);
    expect(manifest.background_color).toMatch(hex);
    expect(manifest.theme_color).toMatch(hex);
  });
  it('ikone postoje na disku sa tačnim dimenzijama i bez alfa kanala', () => {
    const purposes = manifest.icons.map((i: { purpose: string }) => i.purpose);
    expect(purposes).toContain('any');
    expect(purposes).toContain('maskable');
    const sizes = manifest.icons.map((i: { sizes: string }) => i.sizes);
    expect(sizes).toContain('192x192');
    expect(sizes).toContain('512x512');
    for (const i of manifest.icons) {
      const file = join(pub, i.src.replace(/^\//, ''));
      expect(existsSync(file)).toBe(true);
      const [w, h] = i.sizes.split('x').map(Number);
      const p = png(file);
      expect([p.w, p.h]).toEqual([w, h]);
      expect(p.colorType).toBe(2);
    }
  });
  it('apple-touch-icon je 180x180 bez alfa kanala', () => {
    const p = png(join(pub, 'apple-touch-icon.png'));
    expect([p.w, p.h, p.colorType]).toEqual([180, 180, 2]);
  });
});

describe('public/index.html šablon', () => {
  it('ima manifest, apple-touch-icon, theme-color i Expo placeholdere', () => {
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    expect(html).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png" />');
    expect(html).toContain('name="theme-color"');
    expect(html).toContain('name="apple-mobile-web-app-capable"');
    expect(html).toContain('name="apple-mobile-web-app-title"');
    expect(html).toContain('%LANG_ISO_CODE%');
    expect(html).toContain('%WEB_TITLE%');
    expect(html).toContain('</body>');
    expect(html.match(/name="viewport"/g)).toHaveLength(1);
  });
  it('Expo ubacuje ulaznu skriptu na prvi zatvarajući body tag: on mora biti stvarni, ne u komentaru', () => {
    // Regression: a comment containing the body closing tag made Expo put the entry script inside
    // the comment, so the staging page stayed blank (the bundle was never requested).
    const first = html.indexOf('</body>');
    expect(first).toBeGreaterThan(-1);
    expect(html.match(/<\/body>/g)).toHaveLength(1);
    // Simulate Expo: insert the entry script at the first closing body tag, then drop all comments.
    const withEntry = html.replace('</body>', '<script src="/entry.js" defer></script></body>');
    const withoutComments = withEntry.replace(/<!--[\s\S]*?-->/g, '');
    expect(withoutComments).toContain('<script src="/entry.js" defer></script>');
  });
  it('nema inline skripte (CSP script-src self) ni service worker-a', () => {
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/serviceWorker/i);
  });
});
