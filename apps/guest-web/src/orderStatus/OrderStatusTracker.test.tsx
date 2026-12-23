import { describe, expect, it, vi } from 'vitest';

// renderToStaticMarkup reads the store's initial state, so the language has to be saved
// before @/i18n is first imported (setLang() afterwards would not show up in the markup).
vi.hoisted(() => localStorage.setItem('guest-lang', 'sr'));

import { renderToStaticMarkup } from 'react-dom/server';
import { OrderStatusView } from './OrderStatusTracker';
import { LANGS, MESSAGES, translate } from '@/i18n';
import { STEPS, announceKey, stepLabelKey } from './orderStatus';

describe('OrderStatusView', () => {
  it('says the step may be out of date when stale, in a status region', () => {
    const withStep = renderToStaticMarkup(<OrderStatusView step="preparing" stale />);
    expect(withStep).toContain('role="status"');
    expect(withStep).toContain(translate('sr', 'orderStatus.stale'));
    // never got a step at all: still says so instead of rendering nothing
    expect(renderToStaticMarkup(<OrderStatusView step={null} stale />)).toContain(
      translate('sr', 'orderStatus.stale')
    );
    expect(renderToStaticMarkup(<OrderStatusView step="preparing" />)).not.toContain(
      'role="status"'
    );
  });

  // The markup above is Serbian only (the store snapshot is fixed), so the other languages are
  // checked on the dictionary itself: present, and really translated, not a copy of the Serbian.
  it.each(LANGS.filter((l) => l !== 'sr'))('has its own orderStatus.stale text in %s', (lang) => {
    const text = MESSAGES[lang]['orderStatus.stale'];
    expect(text.length).toBeGreaterThan(20);
    expect(text).not.toBe(MESSAGES.sr['orderStatus.stale']);
  });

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
