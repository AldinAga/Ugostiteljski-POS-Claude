import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Only "Centralni admin" may be called an admin in copy the owner reads. These pages are
// shared by every module, so the check is on the shipped source rather than one rendering.
const root = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

describe('user-facing copy avoids administrator wording', () => {
  it('PermissionGate sends the user to the venue owner', () => {
    const source = read('components/PermissionGate.tsx');
    expect(source).not.toMatch(/administrator/i);
    // Prettier may wrap JSX text anywhere, so compare with whitespace collapsed.
    expect(source.replace(/\s+/g, ' ')).toContain('vlasniku lokala');
  });

  it('settings module copy is ekavian and avoids Croatian words', () => {
    const source = read('app/(dashboard)/settings/page.tsx');
    expect(source).not.toMatch(/poslužitelj|omogućuje|Promjena modula|uspjela/);
    expect(source).toContain('Promena modula nije uspela.');
  });

  it('settings refers to the Centralni admin, not a central administrator', () => {
    const source = read('app/(dashboard)/settings/page.tsx');
    expect(source).not.toMatch(/administrator/i);
    expect(source).toContain('Centralnog admina');
  });
});
