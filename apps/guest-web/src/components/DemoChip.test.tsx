import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { DemoChip } from './DemoChip';

describe('guest DEMO chip', () => {
  it('shows for a demo session', () => {
    expect(renderToStaticMarkup(<DemoChip isDemo />)).toContain('DEMO');
  });
  it('is absent for a real tenant and for sessions stored before the field existed', () => {
    expect(renderToStaticMarkup(<DemoChip isDemo={false} />)).toBe('');
    expect(renderToStaticMarkup(<DemoChip />)).toBe('');
  });
});
