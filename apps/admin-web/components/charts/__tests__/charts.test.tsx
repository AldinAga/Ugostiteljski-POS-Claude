import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Sparkline } from '../Sparkline';
import { BarChart } from '../BarChart';

afterEach(cleanup);

describe('charts', () => {
  it('Sparkline exposes data in its accessible name', () => {
    render(
      <Sparkline
        ariaLabel="Prodaja"
        points={[
          { label: 'pon', value: 0, display: '0 RSD' },
          { label: 'uto', value: 500, display: '500 RSD' },
        ]}
      />
    );
    expect(screen.getByRole('img').getAttribute('aria-label')).toContain('uto: 500 RSD');
  });

  it('BarChart scales widest bar to 100%', () => {
    const { container } = render(
      <BarChart
        ariaLabel="Top"
        items={[
          { label: 'A', value: 10, display: '10' },
          { label: 'B', value: 5, display: '5' },
        ]}
      />
    );
    const bars = container.querySelectorAll<HTMLElement>('div[style]');
    expect(bars[0].style.width).toBe('100%');
    expect(bars[1].style.width).toBe('50%');
  });
});
