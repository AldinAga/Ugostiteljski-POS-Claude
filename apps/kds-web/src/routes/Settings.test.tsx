import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Settings } from './Settings';

describe('Settings toggles', () => {
  it('expose on/off as role=switch with aria-checked only (aria-pressed is invalid on a switch)', () => {
    render(<Settings />);
    const sw = screen.getByRole('switch', { name: /Veliki fontovi/ });
    expect(sw).toHaveAttribute('aria-checked');
    expect(sw).not.toHaveAttribute('aria-pressed');
  });
});
