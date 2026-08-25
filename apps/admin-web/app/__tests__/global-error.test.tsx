import { render, screen, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const reportCrash = vi.fn();
vi.mock('@/lib/report-crash', () => ({ reportCrash: (...a: unknown[]) => reportCrash(...a) }));

import GlobalError from '../global-error';
import ErrorBoundaryPage from '../error';

afterEach(() => {
  cleanup();
  reportCrash.mockClear();
});

/**
 * `global-error.tsx` renders its own <html>/<body> because Next replaces the
 * whole document when the root layout is what failed. React happily renders
 * those into a container here; jsdom logs a validateDOMNesting warning that is
 * expected and not a defect.
 */
describe('app/global-error.tsx (root boundary)', () => {
  it('shows Serbian recovery copy rather than a stack trace', () => {
    const error = new Error('root layout exploded');
    error.stack = 'Error: root layout exploded\n    at RootLayout (layout.tsx:1:1)';
    render(<GlobalError error={error} reset={() => {}} />);

    expect(screen.getByText('Greška')).toBeDefined();
    expect(screen.getByText(/Aplikacija se nije mogla učitati/)).toBeDefined();
    expect(document.body.textContent).not.toContain('RootLayout');
    expect(document.body.textContent).not.toContain('layout.tsx');
  });

  it('offers a reload affordance that calls reset', () => {
    const reset = vi.fn();
    render(<GlobalError error={new Error('boom')} reset={reset} />);
    const button = screen.getByRole('button', { name: 'Pokušaj ponovo' });
    button.click();
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('reports the crash exactly once', () => {
    const error = new Error('boom');
    render(<GlobalError error={error} reset={() => {}} />);
    expect(reportCrash).toHaveBeenCalledTimes(1);
    expect(reportCrash).toHaveBeenCalledWith(error);
  });

  it('surfaces the Next digest, the only id support can act on', () => {
    const error = Object.assign(new Error('boom'), { digest: 'abc123' });
    render(<GlobalError error={error} reset={() => {}} />);
    expect(screen.getByText('abc123')).toBeDefined();
  });
});

describe('app/error.tsx (route-segment boundary)', () => {
  it('reports the crash and shows Serbian copy with a retry', () => {
    const reset = vi.fn();
    const error = new Error('page exploded');
    render(<ErrorBoundaryPage error={error} reset={reset} />);

    expect(screen.getByText('Greška')).toBeDefined();
    expect(screen.getByText(/Došlo je do neočekivane greške/)).toBeDefined();
    expect(reportCrash).toHaveBeenCalledWith(error);

    screen.getByRole('button', { name: 'Pokušaj ponovo' }).click();
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('does not render the error message to the operator', () => {
    render(<ErrorBoundaryPage error={new Error('SECRET_INTERNAL_DETAIL')} reset={() => {}} />);
    expect(document.body.textContent).not.toContain('SECRET_INTERNAL_DETAIL');
  });
});
