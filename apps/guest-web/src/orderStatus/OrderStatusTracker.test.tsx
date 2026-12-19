import { describe, expect, it, vi } from 'vitest';

// renderToStaticMarkup reads the store's initial state, so the language has to be saved
// before @/i18n is first imported (setLang() afterwards would not show up in the markup).
vi.hoisted(() => localStorage.setItem('guest-lang', 'sr'));

import { renderToStaticMarkup } from 'react-dom/server';
import { OrderStatusView } from './OrderStatusTracker';
import { LANGS, translate } from '@/i18n';
import { STEPS, announceKey, stepLabelKey } from './orderStatus';

describe('OrderStatusView', () => {
  it('renders nothing when there is no tracked order', () => {
    expect(renderToStaticMarkup(<OrderStatusView step={null} />)).toBe('');
  });

  it('lists the three steps and marks only the current one with aria-current', () => {
    const html = renderToStaticMarkup(<OrderStatusView step="preparing" />);
    for (const s of STEPS) expect(html).toContain(translate('sr', stepLabelKey(s)));
    expect(html.match(/aria-current="step"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-current="step"[^>]*>[\s\S]*?U pripremi/);
  });

  it('announces the current step in a polite live region', () => {
    const html = renderToStaticMarkup(<OrderStatusView step="ready" />);
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('Spremno je');
  });

  it('shows an honest message, not a step list, for a cancelled order', () => {
    const html = renderToStaticMarkup(<OrderStatusView step="cancelled" />);
    expect(html).toContain('otkazana');
    expect(html).not.toContain('<ol');
  });

  it('has a distinct translation of every status string in all languages', () => {
    for (const s of ['received', 'preparing', 'ready', 'cancelled'] as const) {
      const texts = LANGS.map((l) => translate(l, announceKey(s)));
      expect(new Set(texts).size).toBe(LANGS.length);
    }
    expect(translate('en', stepLabelKey('preparing'))).toBe('Preparing');
    expect(translate('de', stepLabelKey('preparing'))).toBe('In Zubereitung');
  });
});
