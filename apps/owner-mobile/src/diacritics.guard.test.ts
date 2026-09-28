import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Guard: user-facing Serbian copy must carry its diacritics. The app shipped
 * "Dobrodosli", "Pocetna", "Podesavanja"… for months because nothing looked.
 * This scans every string literal and JSX text node in src/ (tests and
 * comments excluded) for the ASCII-ized spellings that actually occurred.
 * Extend the list when a new one slips through.
 */
const ASCII_IZED = [
  'dobrodosli',
  'azurno',
  'azurirano',
  'azuriranje',
  'pocetna',
  'izvestaj',
  'izvestaji',
  'izvestaja',
  'podesavanja',
  'obavestenja',
  'obavestenje',
  'greska',
  'pokusajte',
  'pokusaj',
  'ucitavanje',
  'ucitati',
  'moguce',
  'zelite',
  'kriticno',
  'kriticnih',
  'resene',
  'reseno',
  'potvrdjeno',
  'jos',
  'racun',
  'racuna',
  'prosecan',
  'prosecna',
  'danasnji',
  'naruciti',
  'pretrazi',
  'nesto',
];

const SRC = join(__dirname);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(p, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(p);
  }
  return out;
}

/** String literals + JSX text of a file, comments stripped. */
export function userFacingChunks(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const chunks: string[] = [];
  for (const m of code.matchAll(/'([^'\n]*)'|"([^"\n]*)"|`([^`]*)`/g)) {
    chunks.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  for (const m of code.matchAll(/>\s*([^<>{}]+?)\s*</g)) chunks.push(m[1]);
  return chunks;
}

export function findAsciiIzed(text: string): string[] {
  const re = new RegExp(`\\b(${ASCII_IZED.join('|')})\\b`, 'gi');
  return text.match(re) ?? [];
}

describe('Serbian diacritics guard', () => {
  it('detects an ASCII-ized word in JSX text and in a literal', () => {
    const sample = `<Text>Dobrodosli,</Text>; const t = 'Podesavanja';`;
    const hits = userFacingChunks(sample).flatMap(findAsciiIzed);
    expect(hits).toEqual(expect.arrayContaining(['Dobrodosli', 'Podesavanja']));
  });

  it('does not flag correctly spelled copy', () => {
    const sample = `<Text>Dobrodošli,</Text>; const t = 'Podešavanja';`;
    expect(userFacingChunks(sample).flatMap(findAsciiIzed)).toEqual([]);
  });

  it('no owner-mobile source ships ASCII-ized Serbian copy', () => {
    const files = sourceFiles(SRC);
    // Sanity: an empty file list would make this pass vacuously.
    expect(files.length).toBeGreaterThan(30);
    const offenders = files.flatMap((f) =>
      userFacingChunks(readFileSync(f, 'utf8'))
        .flatMap(findAsciiIzed)
        .map((w) => `${relative(SRC, f)}: ${w}`)
    );
    expect(offenders).toEqual([]);
  });
});
