import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { DemoChipView } from './DemoChip';
import { isDemoSession } from '@/utils/sessionAuth';

describe('DEMO chip', () => {
  it('renders a non-dismissible „DEMO" label for a demo tenant', () => {
    const html = renderToStaticMarkup(<DemoChipView isDemo />);
    expect(html).toContain('DEMO');
    expect(html).toContain('role="status"');
    expect(html).not.toContain('<button');
  });

  it('renders nothing for a real tenant', () => {
    expect(renderToStaticMarkup(<DemoChipView isDemo={false} />)).toBe('');
  });

  it('reads isDemo only from session.tenant.isDemo === true', () => {
    expect(isDemoSession(null)).toBe(false);
    expect(isDemoSession(undefined)).toBe(false);
    expect(isDemoSession({ tenant: { isDemo: false } } as never)).toBe(false);
    expect(isDemoSession({} as never)).toBe(false);
    expect(isDemoSession({ tenant: { isDemo: true } } as never)).toBe(true);
  });
});
