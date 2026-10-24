import { slugFor } from './tenant-provisioning.service';

describe('slugFor', () => {
  const id = 'abcdef12-0000-4000-8000-000000000000';

  it('transliterates Serbian diacritics, including dj', () => {
    expect(slugFor('Šumadijska Ćuprija Čačak Žaba Đurđevak', id)).toBe(
      'sumadijska-cuprija-cacak-zaba-djurdjevak-abcdef12'
    );
  });

  it('falls back to a generic base for empty or symbol-only names', () => {
    expect(slugFor('', id)).toBe('restoran-abcdef12');
    expect(slugFor('!!! ???', id)).toBe('restoran-abcdef12');
  });

  it('gives two clients with the same name different slugs', () => {
    const other = '12345678-0000-4000-8000-000000000000';
    expect(slugFor('Kafana', id)).not.toBe(slugFor('Kafana', other));
  });

  it('keeps the slug within the 100 character column', () => {
    expect(slugFor('a'.repeat(300), id).length).toBeLessThanOrEqual(100);
  });
});
