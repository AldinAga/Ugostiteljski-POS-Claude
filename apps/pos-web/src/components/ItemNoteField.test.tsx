import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ItemNoteField } from './ItemNoteField';
import { QuantityModal } from './QuantityModal';
import { ItemOptionsModal } from './ItemOptionsModal';
import type { Product } from '@/stores';

const noop = () => {};

function chips(html: string): string[] {
  return [...html.matchAll(/<button[^>]*class="item-chip[^"]*"[^>]*>([^<]*)<\/button>/g)].map(
    (m) => m[1]
  );
}

describe('ItemNoteField', () => {
  it('shows food notes under "Napomena za kuhinju" for a kitchen item', () => {
    const html = renderToStaticMarkup(
      <ItemNoteField value="" onChange={noop} prepArea="kitchen" />
    );
    expect(html).toContain('Napomena za kuhinju');
    expect(chips(html)).toContain('Dobro pečeno');
    expect(chips(html)).not.toContain('Bez leda');
  });

  it('shows drink notes under "Napomena za šank" for a bar item', () => {
    const html = renderToStaticMarkup(<ItemNoteField value="" onChange={noop} prepArea="bar" />);
    expect(html).toContain('Napomena za šank');
    expect(html).not.toContain('kuhinju');
    expect(chips(html)).toEqual(['Bez šećera', 'Sa mlekom', 'Bez leda', 'Sa limunom', 'Za poneti']);
  });

  it('shows only the universal notes under a plain "Napomena" when the station is unknown', () => {
    const html = renderToStaticMarkup(
      <ItemNoteField value="" onChange={noop} prepArea="unknown" />
    );
    expect(html).toContain('>Napomena<');
    expect(html).not.toContain('kuhinju');
    expect(chips(html)).toEqual(['Alergija', 'Za poneti']);
  });

  it('keeps the free-text field', () => {
    const html = renderToStaticMarkup(<ItemNoteField value="x" onChange={noop} prepArea="bar" />);
    expect(html).toContain('class="item-note-input"');
  });
});

describe('the add-item dialogs pass the product station through', () => {
  const coffee: Product = {
    id: 'p-kafa',
    categoryId: null,
    name: 'Domaća kafa',
    basePriceMinor: 19000,
    currency: 'RSD',
    isActive: true,
    displayOrder: 0,
    kitchenStation: 'Beverages',
    modifierGroups: [],
  };

  it('QuantityModal for a drink shows the bar heading', () => {
    const html = renderToStaticMarkup(
      <QuantityModal productName="Domaća kafa" prepArea="bar" onConfirm={noop} onCancel={noop} />
    );
    expect(html).toContain('Napomena za šank');
    expect(chips(html)).not.toContain('Bez luka');
  });

  it('ItemOptionsModal reads the station from the product itself', () => {
    const html = renderToStaticMarkup(
      <ItemOptionsModal product={coffee} onConfirm={noop} onCancel={noop} />
    );
    expect(html).toContain('Napomena za šank');
    expect(chips(html)).not.toContain('Dobro pečeno');
  });
});
