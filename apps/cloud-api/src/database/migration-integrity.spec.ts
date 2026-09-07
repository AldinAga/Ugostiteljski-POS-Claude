import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

/**
 * Migration/journal integrity.
 *
 * These checks also exist as a PostToolUse hook
 * (.claude/hooks/check-migration-journal.mjs), which is what caught three
 * broken `when` values that had silently skipped migrations 0009, 0010 and
 * 0013. A hook only protects the machine it is configured on; the checks are
 * pure filesystem reads, so they belong here too, where CI and every
 * contributor run them.
 *
 * `when` is the assertion that matters most and is the least obvious. It is
 * not a timestamp for humans: drizzle applies a migration only when its `when`
 * exceeds the maximum already recorded in the database (pg-core/dialect.cjs
 * reads that maximum once, before the apply loop), so an entry whose `when`
 * goes backwards is never applied — no error, no warning, no row.
 *
 * NOTE ON THE SHAPE OF THESE ASSERTIONS: each one collects offenders into a
 * list and expects it to be empty, which reports every offender at once
 * instead of only the first. The cost is that an EMPTY INPUT satisfies them
 * just as well as a clean one, so the last test in the house-style block
 * asserts the input is non-empty. Without it, deleting every hand-written
 * migration would turn this file green.
 */

const MIGRATIONS_DIR = join(__dirname, 'migrations');
const JOURNAL_PATH = join(MIGRATIONS_DIR, 'meta', '_journal.json');

/** Migrations from 0014 on are hand-written; 0000-0013 are drizzle output and
 *  are deliberately exempt from the house-style rules below. */
const FIRST_HAND_WRITTEN_IDX = 14;

interface JournalEntry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
}

function sqlTags(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .map((f) => basename(f, '.sql'))
    .sort();
}

function journalEntries(): JournalEntry[] {
  const parsed = JSON.parse(readFileSync(JOURNAL_PATH, 'utf8'));
  return parsed.entries as JournalEntry[];
}

function idxOf(tag: string): number {
  return Number.parseInt(tag.slice(0, 4), 10);
}

function sqlBody(tag: string): string {
  return readFileSync(join(MIGRATIONS_DIR, `${tag}.sql`), 'utf8');
}

describe('migration/journal integrity', () => {
  it('has a journal entry for every .sql file', () => {
    const tags = journalEntries().map((e) => e.tag);
    const missing = sqlTags().filter((t) => !tags.includes(t));
    expect(missing).toEqual([]);
  });

  it('has a .sql file for every journal entry', () => {
    const tags = sqlTags();
    const orphans = journalEntries()
      .map((e) => e.tag)
      .filter((t) => !tags.includes(t));
    expect(orphans).toEqual([]);
  });

  it('numbers idx densely from 0, in array order', () => {
    const actual = journalEntries().map((e) => e.idx);
    const expected = actual.map((_, i) => i);
    expect(actual).toEqual(expected);
  });

  it('matches each tag prefix to its idx', () => {
    const mismatched = journalEntries()
      .filter((e) => idxOf(e.tag) !== e.idx)
      .map((e) => `${e.tag} has idx ${e.idx}`);
    expect(mismatched).toEqual([]);
  });

  it('increases `when` strictly, so no migration is skipped at apply time', () => {
    const entries = journalEntries();
    const regressions = entries
      .filter((e, i) => i > 0 && e.when <= entries[i - 1]!.when)
      .map((e) => `${e.tag} (${e.when}) does not exceed its predecessor`);
    expect(regressions).toEqual([]);
  });

  it('uses version 7 with breakpoints on every entry', () => {
    const wrong = journalEntries()
      .filter((e) => e.version !== '7' || e.breakpoints !== true)
      .map((e) => e.tag);
    expect(wrong).toEqual([]);
  });

  it('reads a non-empty journal, so the assertions above have something to check', () => {
    expect(journalEntries().length).toBeGreaterThan(0);
    expect(sqlTags().length).toBeGreaterThan(0);
  });

  describe('house style, for hand-written migrations only', () => {
    const handWritten = () => sqlTags().filter((t) => idxOf(t) >= FIRST_HAND_WRITTEN_IDX);

    it('opens each one with a comment explaining why it exists', () => {
      const undocumented = handWritten().filter((t) => !sqlBody(t).trimStart().startsWith('--'));
      expect(undocumented).toEqual([]);
    });

    it('guards each one so re-applying it is harmless', () => {
      const unguarded = handWritten().filter(
        (t) => !/IF NOT EXISTS|IF EXISTS|DO \$\$/i.test(sqlBody(t))
      );
      expect(unguarded).toEqual([]);
    });

    it('covers at least the hand-written range, so the suite cannot pass vacuously', () => {
      // Without this, deleting every hand-written migration would make the two
      // assertions above pass over an empty list.
      expect(handWritten().length).toBeGreaterThanOrEqual(8);
    });
  });
});
