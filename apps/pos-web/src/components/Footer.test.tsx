import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { Footer } from './Footer';

const at = (path: string) =>
  renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <Footer />
    </MemoryRouter>
  );

describe('Footer ("Developed by" badge)', () => {
  it.each(['/tables', '/orders', '/login'])('is shown on %s', (path) => {
    expect(at(path)).toContain('Developed by');
  });

  // At 1440x900 the fixed bottom-right badge sat on top of the cash pay button: the payment
  // screen's primary action is there, so the badge is not rendered on it at all.
  it('is not rendered on the payment screen', () => {
    expect(at('/payment')).toBe('');
  });
});
