import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

vi.mock('@/hooks/useBoardSync', () => ({ useBoardSync: vi.fn() }));

import { Station } from './Station';

describe('Station', () => {
  it('links to the Expo screen', () => {
    render(
      <MemoryRouter initialEntries={['/station/st-1']}>
        <Routes>
          <Route path="/station/:stationId" element={<Station />} />
        </Routes>
      </MemoryRouter>
    );
    expect(screen.getByRole('link', { name: 'Expo' })).toHaveAttribute('href', '/expo');
  });
});
