import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

vi.mock('./AuthProvider', () => ({ useAuth: () => ({ isAuthenticated: true, logout: vi.fn() }) }));
vi.mock('./Header', () => ({ Header: () => <header /> }));

import { Layout } from './Layout';

afterEach(cleanup);

function renderLayout() {
  const { container } = render(
    <MemoryRouter>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<p>Postavke</p>} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
  return container.querySelector('main') as HTMLElement;
}

describe('Layout scroll area', () => {
  it('offers "Nazad na vrh" once the page has scrolled past the first screen, and uses it', () => {
    const main = renderLayout();
    Object.defineProperty(main, 'clientHeight', { value: 600 });
    main.scrollTo = vi.fn() as unknown as typeof main.scrollTo;
    expect(screen.queryByRole('button', { name: 'Nazad na vrh' })).toBeNull();

    main.scrollTop = 1200;
    fireEvent.scroll(main);
    fireEvent.click(screen.getByRole('button', { name: 'Nazad na vrh' }));
    expect(main.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
  });

  it('shows nothing on a page that fits (the board screens scroll in their own container)', () => {
    const main = renderLayout();
    Object.defineProperty(main, 'clientHeight', { value: 600 });
    fireEvent.scroll(main);
    expect(screen.queryByRole('button', { name: 'Nazad na vrh' })).toBeNull();
  });
});
