import { describe, expect, it } from 'vitest';

// Variable specifier: the checker is a plain .mjs run by node in the Docker build, not part of the TS program.
const checkerPath = '../scripts/check-web-dist.mjs';
const load = async (): Promise<{ entryScriptProblem: (html: string) => string | null }> =>
  import(/* @vite-ignore */ checkerPath);

const ENTRY = '<script src="/_expo/static/js/web/index-abc123.js" defer></script>';

describe('check-web-dist: entryScriptProblem', () => {
  it('accepts a page whose entry script is a real tag', async () => {
    const { entryScriptProblem } = await load();
    expect(
      entryScriptProblem(`<html><body><div id="root"></div>${ENTRY}</body></html>`)
    ).toBeNull();
  });
  it('rejects the staging regression: entry script swallowed by a comment', async () => {
    const { entryScriptProblem } = await load();
    const html = `<html><head><!-- note ${ENTRY}\n</body>; --></head><body><div id="root"></div></body></html>`;
    expect(entryScriptProblem(html)).toMatch(/no entry script/);
  });
  it('rejects a page without any entry script', async () => {
    const { entryScriptProblem } = await load();
    expect(entryScriptProblem('<html><body><div id="root"></div></body></html>')).toMatch(
      /no entry script/
    );
  });
  it('rejects an inline script (CSP)', async () => {
    const { entryScriptProblem } = await load();
    expect(entryScriptProblem(`<body>${ENTRY}<script>alert(1)</script></body>`)).toMatch(
      /inline script/
    );
  });
});
