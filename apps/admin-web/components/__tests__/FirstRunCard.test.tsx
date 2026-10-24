import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { OnboardingProgress } from '@/types';

let canManage = true;
let progress: OnboardingProgress | undefined;
const progressHook = vi.fn();
const replace = vi.fn();

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => canManage }));
vi.mock('@/hooks', () => ({
  useOnboardingProgress: (options?: { enabled?: boolean }) => {
    progressHook(options);
    return { data: options?.enabled ? progress : undefined };
  },
}));

import FirstRunCard from '../FirstRunCard';

const incomplete: OnboardingProgress = {
  steps: [{ key: 'location', status: 'pending', completedAt: null }],
  locationId: null,
  complete: false,
};

describe('FirstRunCard on the dashboard', () => {
  beforeEach(() => {
    canManage = true;
    progress = incomplete;
    progressHook.mockReset();
    replace.mockReset();
    window.sessionStorage.clear();
  });

  it('shows Završite prvo pokretanje until complete', () => {
    const { rerender } = render(<FirstRunCard />);
    expect(screen.getByText('Završite prvo pokretanje')).toBeTruthy();
    const link = screen.getByRole('link', { name: /Nastavi/ });
    expect(link.getAttribute('href')).toBe('/prvo-pokretanje');
    progress = { ...incomplete, complete: true };
    rerender(<FirstRunCard />);
    expect(screen.queryByText('Završite prvo pokretanje')).toBeNull();
  });

  it('an employee without settings.manage sees no card and no request is made', () => {
    canManage = false;
    render(<FirstRunCard />);
    expect(screen.queryByText('Završite prvo pokretanje')).toBeNull();
    expect(progressHook).toHaveBeenCalledWith({ enabled: false });
    expect(replace).not.toHaveBeenCalled();
  });

  it('sends a fresh owner to the wizard once per session', () => {
    const first = render(<FirstRunCard />);
    expect(replace).toHaveBeenCalledWith('/prvo-pokretanje');
    first.unmount();
    render(<FirstRunCard />);
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it('does not redirect when setup is complete', () => {
    progress = { ...incomplete, complete: true };
    render(<FirstRunCard />);
    expect(replace).not.toHaveBeenCalled();
  });
});
