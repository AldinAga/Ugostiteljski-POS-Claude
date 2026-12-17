import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { OrderStatusView } from './OrderStatusTracker';
import { STEP_LABELS } from './orderStatus';

describe('OrderStatusView', () => {
  it('renders nothing when there is no tracked order', () => {
    expect(renderToStaticMarkup(<OrderStatusView step={null} />)).toBe('');
  });

  it('lists the three steps and marks only the current one with aria-current', () => {
    const html = renderToStaticMarkup(<OrderStatusView step="preparing" />);
    for (const label of Object.values(STEP_LABELS)) expect(html).toContain(label);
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
});
