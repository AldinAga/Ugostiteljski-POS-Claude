import { expect, it } from 'vitest';
import config from '../../tailwind.config';

// Tailwind only generates classes it finds in `content`. TONE_CLASS (lib/licence.ts) keeps class
// strings in lib/, so without this glob `dark:bg-red-950` is never built and the red licence strip
// is pink with near-white text in the dark theme.
it('tailwind content scans lib/', () => {
  expect((config.content as string[]).some((g) => g.startsWith('./lib/'))).toBe(true);
});
