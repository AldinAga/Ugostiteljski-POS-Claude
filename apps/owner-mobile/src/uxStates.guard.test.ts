import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { THEME_CONFIG } from './constants';

const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');
const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const files = ['screens', 'components']
  .flatMap((dir) =>
    readdirSync(join(__dirname, dir))
      .filter((f) => /\.tsx$/.test(f))
      .map((f) => `${dir}/${f}`)
  )
  // ErrorBoundary is a class component that receives theme colours as a parameter.
  .filter((f) => !f.endsWith('ErrorBoundary.tsx'));

describe('theme tokens only, no hand-typed colours', () => {
  it.each(files)('%s', (file) => {
    const src = stripComments(read(file));
    expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(src).not.toMatch(/rgba?\(/);
    expect(src).not.toMatch(/['"](white|black|red|green|blue|gray|grey)['"]/);
  });

  it.each(['light', 'dark'] as const)('shadow and scrim tokens exist in the %s theme', (mode) => {
    const c = THEME_CONFIG[mode].colors;
    expect(c.shadow).toBeTruthy();
    expect(c.scrim).toBeTruthy();
  });
});

describe('error states always offer a retry', () => {
  it.each(files)('%s', (file) => {
    const src = stripComments(read(file));
    const tags = src.match(/<(ErrorState|InlineErrorBanner)\b[\s\S]*?\/>/g) ?? [];
    // The Alerts acknowledge error has no retry button: the row's own "Potvrdi" button is the retry.
    for (const tag of tags.filter((t) => !t.includes('message={ackError}')))
      expect(tag).toMatch(/onRetry=/);
  });
});

describe('Restaurants: a failed load is never shown as "no restaurants"', () => {
  const src = read('screens/RestaurantsScreen.tsx');
  it('first-load failure renders ErrorState with retry', () => {
    expect(src).toMatch(
      /if \(error && restaurants\.length === 0 && !submitted\) \{\s*return <ErrorState/
    );
  });
  it('the empty state is suppressed while an error is showing', () => {
    expect(src).toMatch(/error \? null : \(\s*<EmptyState/);
  });
});

describe('Cash session detail: section errors carry a retry', () => {
  const src = read('screens/CashSessionDetailScreen.tsx');
  it.each(['summary', 'movements'])('%s', (name) => {
    expect(src).toMatch(new RegExp(`<InlineErrorBanner message=\\{${name}\\.error\\} onRetry=`));
  });
});
