import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LicenceCapabilities } from '@/components/licence/LicenceExtras';
import type { LicenceStatus } from '@/types/licence';

describe('LicenceCapabilities', () => {
  it('renders a list with a text prefix for every item, not colour alone', () => {
    render(
      <LicenceCapabilities status={{ state: 'EXPIRED', reason: 'suspended' } as LicenceStatus} />
    );
    const list = screen.getByRole('list');
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(6);
    expect(items[5].textContent).toMatch(/^Ne radi: Izveštaji/);
    expect(items[0].textContent).toMatch(/^Radi: Pregled i naplata/);
    expect(items[1].textContent).toMatch(/^Ne radi: Otvaranje i zatvaranje smene/);
    expect(items[2].textContent).toMatch(/^Ne radi: Kuhinja/);
    expect(screen.getByRole('heading', { name: 'Šta radi, a šta ne' })).toBeTruthy();
  });
});
