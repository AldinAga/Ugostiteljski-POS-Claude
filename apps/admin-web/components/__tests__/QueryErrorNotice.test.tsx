import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import { http } from '@/lib/__tests__/httpError';

describe('QueryErrorNotice', () => {
  it('shows the licence message with a link to /pretplata on a 402', () => {
    render(
      <QueryErrorNotice error={http(402, 'licence_blocked')}>
        <p>Nije moguće učitati.</p>
      </QueryErrorNotice>
    );
    expect(screen.getByRole('alert').textContent).toMatch(/blokirana/);
    expect(screen.queryByText('Nije moguće učitati.')).toBeNull();
    expect(screen.getByRole('link', { name: 'Licenca' }).getAttribute('href')).toBe('/pretplata');
  });

  it('leaves any other error to the screen own text', () => {
    render(
      <QueryErrorNotice error={http(500)}>
        <p>Nije moguće učitati.</p>
      </QueryErrorNotice>
    );
    expect(screen.getByText('Nije moguće učitati.')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });
});
